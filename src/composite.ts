import { z } from 'zod';

import type { GitVerseClient } from './client.js';

export interface CompositeTool {
  name: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (client: GitVerseClient, args: Record<string, unknown>) => Promise<unknown>;
}

type Args = Record<string, unknown>;

const str = (description: string) => z.string().describe(description);
const strOpt = (description: string) => z.string().describe(description).optional();
const num = (description: string) => z.number().int().describe(description);
const numOpt = (description: string) => z.number().int().describe(description).optional();

const repoArgs = {
  owner: str('Repository owner'),
  repo: str('Repository name'),
};
const prArg = { pull_number: num('Pull request number') };
const pageArgs = {
  page: numOpt('1-based page number'),
  per_page: numOpt('Items per page'),
};

function asRecord(value: unknown): Args {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Unexpected API response: expected object');
  }
  return value as Args;
}

function asArray(value: unknown): Args[] {
  if (!Array.isArray(value)) throw new Error('Unexpected API response: expected array');
  return value.filter((item): item is Args => typeof item === 'object' && item !== null);
}

function prune(body: Args): Args {
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
}

const enc = (value: unknown): string => encodeURIComponent(String(value));

async function getMyLogin(client: GitVerseClient): Promise<string> {
  const user = asRecord(await client.requestRaw({ method: 'GET', path: '/user' }));
  const login = user['login'];
  if (typeof login !== 'string' || login.length === 0) {
    throw new Error('Cannot resolve authenticated user login');
  }
  return login;
}

const repoPath = (args: Args, suffix = '') =>
  `/repos/${enc(args['owner'])}/${enc(args['repo'])}${suffix}`;
const prPath = (args: Args, suffix = '') =>
  `${repoPath(args)}/pulls/${enc(args['pull_number'])}${suffix}`;
const issuePath = (args: Args, suffix = '') =>
  `${repoPath(args)}/issues/${enc(args['pull_number'])}${suffix}`;
const issueCommentsPath = (args: Args) => `${issuePath(args)}/comments`;

export const compositeTools: CompositeTool[] = [
  {
    name: 'listRepositories',
    description:
      'List repositories. Without arguments lists the authenticated user\'s repositories; pass org to list organization repositories. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({
      org: strOpt('Organization name to list its repositories instead of own'),
      ...pageArgs,
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: typeof args['org'] === 'string' ? `/orgs/${enc(args['org'])}/repos` : '/user/repos',
        query: prune({ page: args['page'], per_page: args['per_page'] }),
      }),
  },
  {
    name: 'getRepository',
    description: 'Get details of a specific repository.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs }),
    handler: async (client, args) =>
      client.requestRaw({ method: 'GET', path: repoPath(args) }),
  },
  {
    name: 'getPullRequests',
    description:
      'List pull requests of a repository. state filters by open/closed. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      state: z.enum(['open', 'closed']).optional().describe('Filter by PR state'),
      ...pageArgs,
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: repoPath(args, '/pulls'),
        query: prune({ state: args['state'], page: args['page'], per_page: args['per_page'] }),
      }),
  },
  {
    name: 'createPullRequest',
    description:
      'Create a pull request from head to base. GitVerse has no reviewer requests — use assignees instead. Pass draft=true to create a draft.',
    readOnly: false,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      title: str('PR title'),
      head: str('Source branch name'),
      base: str('Target branch name'),
      body: strOpt('PR description (markdown)'),
      draft: z.boolean().optional().describe('Create as draft'),
      assignees: z.array(z.string()).optional().describe('Usernames to assign'),
      labels: z.array(z.string()).optional().describe('Label names'),
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'POST',
        path: repoPath(args, '/pulls'),
        body: prune({
          title: args['title'],
          head: args['head'],
          base: args['base'],
          body: args['body'],
          draft: args['draft'],
          assignees: args['assignees'],
          labels: args['labels'],
        }),
      }),
  },
  {
    name: 'getPullRequest',
    description: 'Get details of a specific pull request.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg }),
    handler: async (client, args) => client.requestRaw({ method: 'GET', path: prPath(args) }),
  },
  {
    name: 'updatePullRequest',
    description:
      'Update a pull request: title, body, state (open|closed), base branch. assignees and labels are applied through the issue endpoint because a PR is an issue in GitVerse.',
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...repoArgs,
      ...prArg,
      title: strOpt('New PR title'),
      body: strOpt('New PR description'),
      state: z.enum(['open', 'closed']).optional().describe('New PR state'),
      base: strOpt('New target branch'),
      assignees: z.array(z.string()).optional().describe('Replace assignees'),
      labels: z.array(z.string()).optional().describe('Replace labels'),
    }),
    handler: async (client, args) => {
      const prFields = prune({
        title: args['title'],
        body: args['body'],
        state: args['state'],
        base: args['base'],
      });
      const issueFields = prune({
        assignees: args['assignees'],
        labels: args['labels'],
      });
      if (Object.keys(prFields).length > 0) {
        await client.requestRaw({ method: 'PATCH', path: prPath(args), body: prFields });
      }
      if (Object.keys(issueFields).length > 0) {
        await client.requestRaw({
          method: 'PATCH',
          path: issuePath(args),
          body: issueFields,
        });
      }
      return client.requestRaw({ method: 'GET', path: prPath(args) });
    },
  },
  {
    name: 'getPullRequestActivity',
    description: 'Get the activity/timeline of a pull request. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg, ...pageArgs }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: issuePath(args, '/timeline'),
        query: prune({ page: args['page'], per_page: args['per_page'] }),
      }),
  },
  {
    name: 'approvePullRequest',
    description: 'Approve a pull request by submitting an APPROVED review.',
    readOnly: false,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg, body: strOpt('Approval comment') }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'POST',
        path: prPath(args, '/reviews'),
        body: prune({ event: 'APPROVED', body: args['body'] }),
      }),
  },
  {
    name: 'unapprovePullRequest',
    description:
      'Remove your approval: finds your latest APPROVED review on the pull request and deletes it.',
    readOnly: false,
    destructive: true,
    schema: z.object({ ...repoArgs, ...prArg }),
    handler: async (client, args) => {
      const login = await getMyLogin(client);
      const reviews = asArray(
        await client.requestRaw({ method: 'GET', path: prPath(args, '/reviews') }),
      );
      const mine = [...reviews].reverse().find(
        (review) =>
          review['state'] === 'APPROVED' &&
          asRecord(review['user'] ?? {})['login'] === login,
      );
      const id = mine?.['id'];
      if (typeof id !== 'number' && typeof id !== 'string') {
        throw new Error(`No APPROVED review by '${login}' found on this pull request`);
      }
      return client.requestRaw({ method: 'DELETE', path: prPath(args, `/reviews/${enc(id)}`) });
    },
  },
  {
    name: 'declinePullRequest',
    description:
      'Decline (close) a pull request. An optional message is posted to the discussion before closing.',
    readOnly: false,
    destructive: true,
    schema: z.object({ ...repoArgs, ...prArg, message: strOpt('Reason for declining') }),
    handler: async (client, args) => {
      const message = args['message'];
      if (typeof message === 'string' && message.length > 0) {
        await client.requestRaw({
          method: 'POST',
          path: issueCommentsPath(args),
          body: { body: message },
        });
      }
      return client.requestRaw({
        method: 'PATCH',
        path: prPath(args),
        body: { state: 'closed' },
      });
    },
  },
  {
    name: 'requestChanges',
    description: 'Request changes on a pull request by submitting a REQUEST_CHANGES review.',
    readOnly: false,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg, body: strOpt('What should be changed') }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'POST',
        path: prPath(args, '/reviews'),
        body: prune({ event: 'REQUEST_CHANGES', body: args['body'] }),
      }),
  },
  {
    name: 'removeChangeRequest',
    description:
      'Remove your change request. WARNING: submits an APPROVED review because GitVerse has no dedicated un-request endpoint.',
    readOnly: false,
    destructive: true,
    schema: z.object({ ...repoArgs, ...prArg, body: strOpt('Optional comment') }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'POST',
        path: prPath(args, '/reviews'),
        body: prune({ event: 'APPROVED', body: args['body'] }),
      }),
  },
  {
    name: 'createDraftPullRequest',
    description: 'Create a draft pull request (equivalent to createPullRequest with draft=true).',
    readOnly: false,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      title: str('PR title'),
      head: str('Source branch name'),
      base: str('Target branch name'),
      body: strOpt('PR description (markdown)'),
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'POST',
        path: repoPath(args, '/pulls'),
        body: prune({
          title: args['title'],
          head: args['head'],
          base: args['base'],
          body: args['body'],
          draft: true,
        }),
      }),
  },
  {
    name: 'getPullRequestComments',
    description: 'List discussion comments on a pull request. Supports since/before filters and page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      ...prArg,
      since: strOpt('Only comments created after this ISO timestamp'),
      before: strOpt('Only comments created before this ISO timestamp'),
      ...pageArgs,
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: issueCommentsPath(args),
        query: prune({
          since: args['since'],
          before: args['before'],
          page: args['page'],
          per_page: args['per_page'],
        }),
      }),
  },
  {
    name: 'addPullRequestComment',
    description:
      'Comment on a pull request. Set is_thread=true to start a thread in its general discussion. Pass inline {path, to, side?} to start a review thread on a line of the diff (commit SHA is resolved automatically). Pass reply_to to reply to a general discussion comment; use replyPullRequestReviewComment for inline diff threads.',
    readOnly: false,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      ...prArg,
      content: str('Comment content (markdown)'),
      is_thread: z.boolean().optional().describe('Start a new thread in the general PR discussion'),
      inline: z
        .object({
          path: str('File path in the diff'),
          to: num('Line number on the selected side of the diff'),
          side: z
            .enum(['LEFT', 'RIGHT'])
            .optional()
            .describe('LEFT for the old version, RIGHT for the new version (default)'),
        })
        .optional()
        .describe('Start an inline review thread on the diff'),
      reply_to: numOpt('Comment id to reply to (general comments only; for inline review threads use replyPullRequestReviewComment)'),
    }),
    handler: async (client, args) => {
      const inline = args['inline'] as Args | undefined;
      const isThread = args['is_thread'];
      if (inline && args['reply_to'] !== undefined) {
        throw new Error('inline cannot be combined with reply_to; use replyPullRequestReviewComment to reply in an existing diff thread');
      }
      if (isThread === true && (inline || args['reply_to'] !== undefined)) {
        throw new Error('is_thread starts a new general discussion thread and cannot be combined with inline or reply_to');
      }
      if (inline) {
        const pull = asRecord(await client.requestRaw({ method: 'GET', path: prPath(args) }));
        const head = asRecord(pull['head'] ?? {});
        const sha = head['sha'];
        if (typeof sha !== 'string' || sha.length === 0) {
          throw new Error('Cannot resolve head commit SHA of the pull request');
        }
        return client.requestRaw({
          method: 'POST',
          path: prPath(args, '/comments'),
          body: prune({
            body: args['content'],
            commit_id: sha,
            path: inline['path'],
            line: inline['to'],
            side: inline['side'],
          }),
        });
      }
      return client.requestRaw({
        method: 'POST',
        path: issueCommentsPath(args),
        body: prune({ body: args['content'], reply_to: args['reply_to'], is_thread: isThread }),
      });
    },
  },
  {
    name: 'getPullRequestReviews',
    description:
      'List reviews of a pull request (id, state APPROVED/REQUEST_CHANGES/COMMENT, author). Review comments themselves are not exposed by the GitVerse public API.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg }),
    handler: async (client, args) =>
      client.requestRaw({ method: 'GET', path: prPath(args, '/reviews') }),
  },
  {
    name: 'replyPullRequestReviewComment',
    description:
      'Reply inside an existing inline review thread of a pull request. comment_id is the id of any comment of the thread (the number in the #comment-<id> anchor of the PR web page). Works through in_reply_to: POST /pulls/{n}/comments.',
    readOnly: false,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      ...prArg,
      comment_id: num('Id of the thread comment to reply to'),
      content: str('Reply content (markdown)'),
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'POST',
        path: prPath(args, '/comments'),
        body: { body: args['content'], in_reply_to: args['comment_id'] },
      }),
  },
  {
    name: 'updatePullRequestComment',
    description: 'Edit a discussion comment on a pull request.',
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...repoArgs,
      ...prArg,
      comment_id: num('Comment id'),
      content: str('New comment content'),
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'PATCH',
        path: `${issueCommentsPath(args)}/${enc(args['comment_id'])}`,
        body: { body: args['content'] },
      }),
  },
  {
    name: 'deletePullRequestComment',
    description: 'Delete a discussion comment on a pull request.',
    readOnly: false,
    destructive: true,
    schema: z.object({
      ...repoArgs,
      ...prArg,
      comment_id: num('Comment id'),
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'DELETE',
        path: `${issueCommentsPath(args)}/${enc(args['comment_id'])}`,
      }),
  },
  {
    name: 'getPullRequestDiff',
    description: 'Get the changed files of a pull request, including per-file patches. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg, ...pageArgs }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: prPath(args, '/files'),
        query: prune({ page: args['page'], per_page: args['per_page'] }),
      }),
  },
  {
    name: 'getPullRequestCommits',
    description: 'List the commits of a pull request. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, ...prArg, ...pageArgs }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: prPath(args, '/commits'),
        query: prune({ page: args['page'], per_page: args['per_page'] }),
      }),
  },
  {
    name: 'listPipelineRuns',
    description:
      'List CI runs (GitVerse Actions, Bitbucket Pipelines analog). Filters: status, branch, event. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      status: z
        .enum(['queued', 'in_progress', 'success', 'failure', 'cancelled', 'unknown'])
        .optional()
        .describe('Filter by run status'),
      branch: strOpt('Filter by branch'),
      event: strOpt('Filter by trigger event'),
      ...pageArgs,
    }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: repoPath(args, '/actions/runs'),
        query: prune({
          status: args['status'],
          branch: args['branch'],
          event: args['event'],
          page: args['page'],
          per_page: args['per_page'],
        }),
      }),
  },
  {
    name: 'getPipelineRun',
    description: 'Get details of a CI run.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, run_id: num('CI run id') }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: repoPath(args, `/actions/runs/${enc(args['run_id'])}`),
      }),
  },
  {
    name: 'runPipeline',
    description: 'Trigger a CI run of a workflow on a branch or tag.',
    readOnly: false,
    destructive: false,
    schema: z.object({
      ...repoArgs,
      workflow: str('Workflow file name or id'),
      ref_type: z.enum(['branch', 'tag']).describe('What ref_name refers to'),
      ref_name: str('Branch or tag name'),
      inputs: z.record(z.string()).optional().describe('Workflow inputs (string values)'),
    }),
    handler: async (client, args) => {
      const queryKey = args['ref_type'] === 'tag' ? 'tag' : 'branch';
      return client.requestRaw({
        method: 'POST',
        path: repoPath(args, `/actions/workflows/${enc(args['workflow'])}/dispatches`),
        query: { [queryKey]: args['ref_name'] },
        body: args['inputs'] ?? {},
      });
    },
  },
  {
    name: 'getPipelineSteps',
    description: 'List jobs (steps) of a CI run. Supports page/per_page.',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, run_id: num('CI run id'), ...pageArgs }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: repoPath(args, `/actions/runs/${enc(args['run_id'])}/jobs`),
        query: prune({ page: args['page'], per_page: args['per_page'] }),
      }),
  },
  {
    name: 'getPipelineStep',
    description: 'Get details of a CI job (step).',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, job_id: num('CI job id') }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: repoPath(args, `/actions/jobs/${enc(args['job_id'])}`),
      }),
  },
  {
    name: 'getPipelineStepLogs',
    description: 'Get logs of a CI job (step).',
    readOnly: true,
    destructive: false,
    schema: z.object({ ...repoArgs, job_id: num('CI job id') }),
    handler: async (client, args) =>
      client.requestRaw({
        method: 'GET',
        path: repoPath(args, `/actions/jobs/${enc(args['job_id'])}/logs`),
      }),
  },
];

export const compositeToolNames = compositeTools.map((tool) => tool.name);
