import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { QuotaEstimator } from './calibration.mjs';
import { UsageStore } from './usage_store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const APP_URI = 'ui://token-usage/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDirArg() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return val;
    }
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'token-usage');
}

function resolveAppHtmlPath() {
  const override = process.env.TOKEN_USAGE_APP_HTML;
  if (override && existsSync(override)) return override;
  return join(PLUGIN_ROOT, 'dist', 'app.html');
}

function formatCompact(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

const dataDir = parseDataDirArg();
const quotaEstimator = new QuotaEstimator(dataDir);
const store = new UsageStore();

const TOOLS = [
  {
    name: 'open_token_usage',
    title: 'Usage',
    description:
      'Open the Antigravity Usage dashboard showing local token consumption, estimated USD value, automatic 5h rolling quota rings, time trends, model breakdown, By Project summary, and conversation drill-down.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['5h', 'today', '7d', '30d', 'all'],
          description: 'Optional initial time range (default: 7d).',
        },
        source: {
          type: 'string',
          enum: ['all', 'antigravity', 'codebuddy'],
          description: 'Optional source filter (default: all).',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace filter label.',
        },
        pool: {
          type: 'string',
          enum: ['all', 'gemini', 'claude_gpt', 'codebuddy'],
          description: 'Optional model pool filter.',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID filter.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'global', title: 'Usage' }],
      },
    },
  },
  {
    name: 'get_usage_overview',
    title: 'Get Usage Overview',
    description: 'App-only tool to fetch filtered token usage overview and quota ring status.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['5h', 'today', '7d', '30d', 'all'] },
        source: { type: 'string', enum: ['all', 'antigravity', 'codebuddy'] },
        workspace: { type: 'string' },
        pool: { type: 'string', enum: ['all', 'gemini', 'claude_gpt', 'codebuddy'] },
        projectId: { type: 'string' },
        search: { type: 'string' },
        sortBy: { type: 'string', enum: ['tokens', 'recent', 'output', 'calls'] },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'get_conversation_detail',
    title: 'Get Conversation Detail',
    description: 'App-only tool to fetch subagent breakdown and per-turn LLM calls for one conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'save_estimated_limits',
    title: 'Save Estimated Usage Limits',
    description: 'App-only tool to persist custom USD-equivalent limits for the 4 rolling windows.',
    inputSchema: {
      type: 'object',
      properties: {
        gemini_5h: { type: 'number', minimum: 1 },
        gemini_weekly: { type: 'number', minimum: 1 },
        claude_gpt_5h: { type: 'number', minimum: 1 },
        claude_gpt_weekly: { type: 'number', minimum: 1 },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'reset_estimated_limits',
    title: 'Reset Estimated Usage Limits',
    description: 'App-only tool to clear custom quota limits (optionally for a single ring or including checkpoints).',
    inputSchema: {
      type: 'object',
      properties: {
        ringKey: {
          type: 'string',
          enum: ['all', 'gemini_5h', 'gemini_weekly', 'claude_gpt_5h', 'claude_gpt_weekly'],
        },
        includeSamples: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'record_quota_sample',
    title: 'Record Native Quota Sample',
    description: 'App-only tool to record a native remaining % checkpoint for multi-point regression.',
    inputSchema: {
      type: 'object',
      properties: {
        ringKey: {
          type: 'string',
          enum: ['gemini_5h', 'gemini_weekly', 'claude_gpt_5h', 'claude_gpt_weekly'],
        },
        nativeRemainingPct: { type: 'number', minimum: 0, maximum: 100 },
      },
      required: ['ringKey', 'nativeRemainingPct'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'clear_quota_samples',
    title: 'Clear Native Quota Samples',
    description: 'App-only tool to clear recorded native % checkpoints.',
    inputSchema: {
      type: 'object',
      properties: {
        ringKey: {
          type: 'string',
          enum: ['all', 'gemini_5h', 'gemini_weekly', 'claude_gpt_5h', 'claude_gpt_weekly'],
        },
        sampleId: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'save_buddy_credits',
    title: 'Save CodeBuddy Credits',
    description: 'App-only tool to anchor CodeBuddy shared credit balance, monthly cap, and refresh day.',
    inputSchema: {
      type: 'object',
      properties: {
        remainingCredits: { type: ['number', 'null'], minimum: 0 },
        monthlyCap: { type: ['number', 'null'], minimum: 1 },
        refreshDay: { type: ['number', 'null'], minimum: 1, maximum: 28 },
        autoResetOnRefresh: { type: 'boolean' },
        clearAnchor: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

const server = new Server(
  { name: 'token-usage', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Usage Dashboard',
      description: 'Interactive Antigravity token consumption and quota ring dashboard',
      mimeType: APP_MIME,
      _meta: {
        ui: { prefersBorder: false },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  const htmlPath = resolveAppHtmlPath();
  if (!existsSync(htmlPath)) {
    throw new Error(`Built UI bundle not found at ${htmlPath}. Run "npm run build:ui".`);
  }
  const html = readFileSync(htmlPath, 'utf-8');
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: html,
        _meta: {
          ui: { prefersBorder: false },
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  try {
    if (name === 'open_token_usage' || name === 'get_usage_overview') {
      const overview = store.getOverview(
        {
          range: args.range || '7d',
          source: args.source || 'all',
          workspace: args.workspace || '',
          pool: args.pool || 'all',
          projectId: args.projectId || '',
          search: args.search || '',
          sortBy: args.sortBy || 'tokens',
        },
        quotaEstimator
      );
      const summaryText = `Usage (${overview.filters.range}): ${formatCompact(
        overview.kpi.totalTokens
      )} tokens (~$${overview.kpi.totalCostUsd.toFixed(2)} API equiv) across ${
        overview.kpi.calls
      } LLM calls in ${overview.kpi.activeConversations} conversations (cache hit ${
        overview.kpi.cacheHitPct
      }%).`;

      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent: overview,
      };
    }

    if (name === 'get_conversation_detail') {
      const detail = store.getConversationDetail(args.conversationId);
      return {
        content: [
          {
            type: 'text',
            text: `Loaded ${detail.totalTurnsCount} calls for "${detail.title}".`,
          },
        ],
        structuredContent: detail,
      };
    }

    if (name === 'save_estimated_limits') {
      quotaEstimator.saveLimits(args);
      const overview = store.getOverview({ range: '7d' }, quotaEstimator);
      return {
        content: [{ type: 'text', text: 'Saved estimated usage limits.' }],
        structuredContent: { quotaRings: overview.quotaRings },
      };
    }

    if (name === 'reset_estimated_limits') {
      quotaEstimator.resetLimits({
        ringKey: args.ringKey || 'all',
        includeSamples: Boolean(args.includeSamples),
      });
      const overview = store.getOverview({ range: '7d' }, quotaEstimator);
      return {
        content: [{ type: 'text', text: 'Reset estimated usage limits to smart defaults.' }],
        structuredContent: { quotaRings: overview.quotaRings },
      };
    }

    if (name === 'record_quota_sample') {
      const allCalls = store.refresh();
      quotaEstimator.recordSample(
        { ringKey: args.ringKey, nativeRemainingPct: args.nativeRemainingPct },
        allCalls
      );
      const overview = store.getOverview({ range: '7d' }, quotaEstimator);
      return {
        content: [{ type: 'text', text: `Recorded checkpoint for ${args.ringKey}.` }],
        structuredContent: { quotaRings: overview.quotaRings },
      };
    }

    if (name === 'clear_quota_samples') {
      quotaEstimator.clearSamples({
        ringKey: args.ringKey || 'all',
        sampleId: args.sampleId || null,
      });
      const overview = store.getOverview({ range: '7d' }, quotaEstimator);
      return {
        content: [{ type: 'text', text: 'Cleared recorded quota checkpoints.' }],
        structuredContent: { quotaRings: overview.quotaRings },
      };
    }

    if (name === 'save_buddy_credits') {
      store.refresh();
      quotaEstimator.saveBuddyCredits({
        remainingCredits: args.remainingCredits ?? null,
        monthlyCap: args.monthlyCap ?? null,
        refreshDay: args.refreshDay ?? null,
        autoResetOnRefresh: args.autoResetOnRefresh ?? true,
        clearAnchor: Boolean(args.clearAnchor),
      });
      const overview = store.getOverview({ range: '7d' }, quotaEstimator);
      return {
        content: [{ type: 'text', text: 'Saved CodeBuddy credit settings.' }],
        structuredContent: { buddyCredits: overview.buddyCredits },
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
