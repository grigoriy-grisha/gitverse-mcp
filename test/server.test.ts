import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { vi, afterEach, describe, expect, it } from 'vitest';

import { GitVerseClient } from '../src/client.js';
import { compositeTools } from '../src/composite.js';
import { createGitVerseServer } from '../src/server.js';
import { SERVER_VERSION } from '../src/version.js';

afterEach(() => {
  vi.restoreAllMocks();
});

async function connect(fakeResponses: Map<RegExp, unknown>) {
  const fetchMock = vi.fn(async (url: string | URL | RequestInfo) => {
    const target = typeof url === 'string' ? url : url.toString();
    for (const [pattern, body] of fakeResponses) {
      if (pattern.test(target)) {
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: target } }), {
      status: 404,
    });
  });

  const client = new GitVerseClient({ token: 't', fetchImpl: fetchMock });
  const server = createGitVerseServer({ client });
  const mcpClient = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  return { mcpClient, fetchMock };
}

describe('gitverse MCP server', () => {
  it('registers exactly the 25 composite tools', async () => {
    const { mcpClient } = await connect(new Map());
    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(compositeTools.length);
    expect(tools).toHaveLength(27);
    const names = tools.map((t) => t.name).sort();
    expect(names).toContain('getRepository');
    expect(names).toContain('approvePullRequest');
    expect(names).toContain('addPullRequestComment');
    expect(names).toContain('runPipeline');
  });

  it('reads SERVER_VERSION from package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it('annotates read-only, additive, and destructive tools accurately', async () => {
    const { mcpClient } = await connect(new Map());
    const { tools } = await mcpClient.listTools();
    const byName = (name: string) => tools.find((t) => t.name === name);

    expect(byName('getRepository')?.annotations?.readOnlyHint).toBe(true);
    expect(byName('getRepository')?.annotations?.destructiveHint).toBe(false);

    expect(byName('addPullRequestComment')?.annotations?.readOnlyHint).toBe(false);
    expect(byName('addPullRequestComment')?.annotations?.destructiveHint).toBe(false);
    expect(byName('createPullRequest')?.annotations?.readOnlyHint).toBe(false);
    expect(byName('createPullRequest')?.annotations?.destructiveHint).toBe(false);
    expect(byName('approvePullRequest')?.annotations?.readOnlyHint).toBe(false);
    expect(byName('approvePullRequest')?.annotations?.destructiveHint).toBe(false);

    expect(byName('deletePullRequestComment')?.annotations?.destructiveHint).toBe(true);
    expect(byName('declinePullRequest')?.annotations?.destructiveHint).toBe(true);
    expect(byName('updatePullRequest')?.annotations?.destructiveHint).toBe(true);
    expect(byName('unapprovePullRequest')?.annotations?.destructiveHint).toBe(true);
    expect(byName('removeChangeRequest')?.annotations?.destructiveHint).toBe(true);
  });

  it('returns plain-text tool results without JSON escaping', async () => {
    const logText = 'line 1\nline 2\nline 3';
    const fetchMock = vi.fn(async () => new Response(logText, { status: 200 }));
    const client = new GitVerseClient({ token: 't', fetchImpl: fetchMock });
    const server = createGitVerseServer({ client });
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    const result = (await mcpClient.callTool({
      name: 'getPipelineStepLogs',
      arguments: { owner: 'acme', repo: 'demo', job_id: 77 },
    })) as { content: Array<{ type: string; text: string }>; isError?: boolean };

    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([{ type: 'text', text: logText }]);
  });

  it('executes a read tool end-to-end and returns JSON text', async () => {
    const repoPayload = { id: 1, name: 'demo', full_name: 'acme/demo', fork: false };
    const { mcpClient, fetchMock } = await connect(
      new Map([[/\/repos\/acme\/demo$/, repoPayload]]),
    );

    const result = (await mcpClient.callTool({
      name: 'getRepository',
      arguments: { owner: 'acme', repo: 'demo' },
    })) as { content: Array<{ type: string; text: string }>; isError?: boolean };

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toEqual(repoPayload);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.gitverse.ru/repos/acme/demo');
    expect(new Headers(init.headers).get('Accept')).toBe(
      'application/vnd.gitverse.object+json; version=1',
    );
  });

  it('starts a thread in the general PR discussion through MCP', async () => {
    const { mcpClient, fetchMock } = await connect(new Map([[/\/issues\/42\/comments$/, { id: 1 }]]));
    const result = await mcpClient.callTool({
      name: 'addPullRequestComment',
      arguments: { owner: 'o', repo: 'r', pull_number: 42, content: 'Discuss this', is_thread: true },
    });

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.gitverse.ru/repos/o/r/issues/42/comments',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ body: 'Discuss this', is_thread: true }) }),
    );
  });

  it('starts a review thread on the old side of the diff through MCP', async () => {
    const { mcpClient, fetchMock } = await connect(new Map([
      [/\/pulls\/42$/, { head: { sha: 'abc123' } }],
      [/\/pulls\/42\/comments$/, { id: 2 }],
    ]));
    const result = await mcpClient.callTool({
      name: 'addPullRequestComment',
      arguments: {
        owner: 'o', repo: 'r', pull_number: 42, content: 'Why remove this?',
        inline: { path: 'src/index.ts', to: 8, side: 'LEFT' },
      },
    });

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.gitverse.ru/repos/o/r/pulls/42/comments',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          body: 'Why remove this?', commit_id: 'abc123', path: 'src/index.ts', line: 8, side: 'LEFT',
        }),
      }),
    );
  });

  it('rejects combining a new general thread with a reply', async () => {
    const { mcpClient, fetchMock } = await connect(new Map());
    const result = await mcpClient.callTool({
      name: 'addPullRequestComment',
      arguments: { owner: 'o', repo: 'r', pull_number: 42, content: 'Discuss this', is_thread: true, reply_to: 1 },
    });

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects combining is_thread=true with inline', async () => {
    const { mcpClient, fetchMock } = await connect(new Map());
    const result = await mcpClient.callTool({
      name: 'addPullRequestComment',
      arguments: {
        owner: 'o',
        repo: 'r',
        pull_number: 42,
        content: 'Discuss this',
        is_thread: true,
        inline: { path: 'src/index.ts', to: 8 },
      },
    });

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects combining inline with reply_to', async () => {
    const { mcpClient, fetchMock } = await connect(new Map());
    const result = await mcpClient.callTool({
      name: 'addPullRequestComment',
      arguments: {
        owner: 'o',
        repo: 'r',
        pull_number: 42,
        content: 'Reply inline',
        inline: { path: 'src/index.ts', to: 8 },
        reply_to: 1,
      },
    });

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports API errors as tool errors instead of crashing', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'repo not found' } }), {
        status: 404,
      }),
    );
    const client = new GitVerseClient({ token: 't', fetchImpl: fetchMock });
    const server = createGitVerseServer({ client });
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    const result = (await mcpClient.callTool({
      name: 'getRepository',
      arguments: { owner: 'missing', repo: 'repo' },
    })) as { content: Array<{ type: string; text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('NOT_FOUND');
  });
});
