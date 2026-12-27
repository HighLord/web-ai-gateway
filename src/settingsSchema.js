/** Field catalog for the dashboard. Values live in config.json / configs/*.json. */

import { googleSchemaGroups } from './adapters/googleai/settings.js';

const SCOPE_OPTIONS = [
  { value: 'inherit', label: 'Use shared setting' },
  { value: 'shared', label: 'Shared file / folder' },
  { value: 'single', label: 'This model only' },
  { value: 'off', label: 'Off' },
];

const MODE_OPTIONS = [
  { value: 'shared', label: 'Shared' },
  { value: 'single', label: 'Per model' },
  { value: 'off', label: 'Off' },
];

export const SERVER_GROUPS = [
  {
    id: 'listen',
    title: 'Listen',
    open: true,
    fields: [
      { path: 'host', type: 'text', label: 'Host', help: 'Use 127.0.0.1 to keep this on your machine.' },
      { path: 'port', type: 'number', label: 'Port', help: 'Restart after changing.', min: 1, max: 65535 },
    ],
  },
  {
    id: 'routing',
    title: 'Routing',
    fields: [
      { path: 'defaultModel', type: 'model', label: 'Default model' },
      { path: 'unknownModelPolicy', type: 'select', label: 'Unknown names', options: [{ value: 'default', label: 'Fall back to default model' }, { value: 'strict', label: '404 model_not_found' }] },
      { path: 'aliases', type: 'aliases', label: 'Aliases', help: 'One per line: claude-* -> copilot' },
    ],
  },
  {
    id: 'prompts',
    title: 'Prompts, memory, skills',
    help: 'Master prompt applies to every model. Memory and skills can be one shared store or a file/folder per model.',
    fields: [
      { path: 'instructions', type: 'textarea', label: 'Master system prompt' },
      { path: 'memory.mode', type: 'select', label: 'Memory', options: MODE_OPTIONS, help: 'Shared = data/memory/shared.md. Per model = data/memory/<provider>.md.' },
      { path: 'skills.mode', type: 'select', label: 'Skills', options: MODE_OPTIONS, help: 'Shared = data/skills/shared/. Per model = data/skills/<provider>/.' },
    ],
  },
  {
    id: 'access',
    title: 'Access',
    fields: [
      { path: 'cors.allowedOrigins', type: 'lines', label: 'CORS origins', help: 'One origin per line.' },
    ],
  },
];

const QUEUE_GROUP = {
  id: 'limits',
  title: 'Queue',
  fields: [
    { path: 'enabled', type: 'toggle', label: 'Enabled', help: 'Off hides this model from /v1/models.' },
    { path: 'limits.maxConcurrent', type: 'number', label: 'Max concurrent', min: 1 },
    { path: 'limits.minIntervalMs', type: 'number', label: 'Min interval (ms)', min: 0 },
    { path: 'limits.maxQueueLength', type: 'number', label: 'Max queue length', min: 0 },
    { path: 'turnTimeoutMs', type: 'number', label: 'Turn timeout (ms)', min: 1000 },
    { path: 'exposeReasoning', type: 'toggle', label: 'Expose reasoning' },
  ],
};

// The answer limit and reasoning toggle are replaced by Google's own groups.
const QUEUE_GROUP_GOOGLE = { ...QUEUE_GROUP, fields: QUEUE_GROUP.fields.filter((field) => !['turnTimeoutMs', 'exposeReasoning'].includes(field.path)) };

const PROMPT_GROUP = {
  id: 'prompt',
  title: 'System prompt',
  fields: [
    { path: 'instructions', type: 'textarea', label: 'System prompt for this model', help: 'Added after the master prompt. Leave empty to use only the master prompt.' },
    { path: 'memoryMode', type: 'select', label: 'Memory', options: SCOPE_OPTIONS },
    { path: 'skillsMode', type: 'select', label: 'Skills', options: SCOPE_OPTIONS },
  ],
};

const CHUNK_GROUP = {
  id: 'chunking',
  title: 'Long prompts',
  help: 'Off sends the whole prompt as one message.',
  fields: [
    { path: 'overrides.chunking.enabled', type: 'toggle', label: 'Chunk long prompts' },
    { path: 'overrides.chunking.wordsPerPart', type: 'number', label: 'Words per part', min: 1 },
    { path: 'overrides.chunking.maxChars', type: 'number', label: 'Max characters per part', min: 1 },
    { path: 'overrides.chunking.delayMs', type: 'number', label: 'Pause between parts (ms)', min: 0 },
    { path: 'overrides.chunking.retries', type: 'number', label: 'Retries per failed part', min: 0 },
    { path: 'overrides.chunking.ackPattern', type: 'text', label: 'Acknowledgement pattern' },
    { path: 'overrides.chunking.waitNote', type: 'textarea', label: 'Wait note', help: '{part} and {total} become numbers.' },
    { path: 'overrides.chunking.finalNote', type: 'textarea', label: 'Final note' },
    { path: 'overrides.batchSteering.enabled', type: 'toggle', label: 'Steering' },
  ],
};

const KEEP_CHAT_GROUP = {
  id: 'keep-chat',
  title: 'Keep chat open',
  help: 'All batches of one request always go into one chat. This also sends follow-ups into it until you press New chat.',
  fields: [
    { path: 'keepChatOpen', type: 'toggle', label: 'Keep one chat open', help: 'Off starts a new chat for every request.' },
    { path: 'keepChatSend', type: 'select', label: 'Follow-ups send', options: [{ value: 'unsent', label: 'unsent' }, { value: 'last_batches', label: 'last_batches' }], help: 'unsent: only text this chat has not received. last_batches: the last batches of the whole prompt.' },
    { path: 'keepChatUnsentRetries', type: 'number', label: 'Retries for unsent follow-ups', min: 0 },
    { path: 'keepChatLastBatches', type: 'number', label: 'Batches sent per follow-up', min: 1, help: 'Only with last_batches.' },
  ],
};

const COPILOT_KEEP_CHAT_GROUP = {
  ...KEEP_CHAT_GROUP,
  help: 'Follow-ups go into the same chat and carry only text it has not received, until you press New chat.',
  fields: KEEP_CHAT_GROUP.fields.filter((field) => ['keepChatOpen', 'keepChatUnsentRetries'].includes(field.path)),
};

export const PROVIDER_PAGES = {
  copilot: {
    title: 'Copilot',
    groups: [
      QUEUE_GROUP,
      PROMPT_GROUP,
      {
        id: 'copilot-mode',
        title: 'Modes',
        help: 'Tone is the Copilot field that selects Quick vs Think.',
        fields: [
          { path: 'defaultMode', type: 'select', label: 'Default mode', options: [{ value: 'quick', label: 'Quick response' }, { value: 'deep', label: 'Think deeper' }] },
          { path: 'chathubBaseUrl', type: 'text', label: 'Chathub URL' },
          { path: 'modes.quick.timeoutMs', type: 'number', label: 'Quick timeout (ms)', min: 1000 },
          { path: 'modes.deep.timeoutMs', type: 'number', label: 'Think timeout (ms)', min: 1000 },
        ],
      },
      CHUNK_GROUP,
      COPILOT_KEEP_CHAT_GROUP,
    ],
  },
  googleai: {
    title: 'Google AI Mode',
    groups: [QUEUE_GROUP_GOOGLE, PROMPT_GROUP, ...googleSchemaGroups()],
  },
  metaai: {
    title: 'Meta AI',
    groups: [
      QUEUE_GROUP,
      PROMPT_GROUP,
      {
        id: 'meta-prompt',
        title: 'Prompt extras',
        fields: [
          { path: 'prefix', type: 'textarea', label: 'Text before the prompt' },
          { path: 'prefixToolsOnly', type: 'toggle', label: 'Prefix only on tool requests' },
          { path: 'gatewayUrl', type: 'text', label: 'Gateway URL' },
          { path: 'toolDescLimit', type: 'number', label: 'Shorten tool descriptions', min: 0 },
          { path: 'paramDescLimit', type: 'number', label: 'Shorten parameter descriptions', min: 0 },
          { path: 'callStyle', type: 'select', label: 'Command format', options: [{ value: 'json_action', label: 'JSON block (Meta AI accepts this)' }, { value: 'tags', label: '<tool_call> tags' }] },
          { path: 'callInstructions', type: 'textarea', label: 'Command instructions', help: 'JSON block only. Tells the model how to write a command. Empty sends no format instruction.' },
        ],
      },
      CHUNK_GROUP,
      KEEP_CHAT_GROUP,
    ],
  },
};

export const DASHBOARD_PROVIDERS = Object.keys(PROVIDER_PAGES);

function walkFields(groups) {
  return (groups ?? []).flatMap((group) => [...(group.fields ?? []), ...walkFields(group.groups)]);
}

export function fieldsFor(provider) {
  return walkFields(PROVIDER_PAGES[provider]?.groups);
}

export function settingsSchema() {
  return { server: SERVER_GROUPS, providers: PROVIDER_PAGES };
}
