import { randomBytes, randomUUID } from 'node:crypto';
import { resolveModel, pipelineOptions } from '../router.js';
import { ProviderError } from '../errors.js';
import { splitPrompt, wrapPart } from '../pipeline/promptChunker.js';
import { runBatch, trackJob } from '../pipeline/batchSteering.js';
import { withMemory, withSaved, roomBesideMemory } from '../pipeline/memory.js';
import { renderPrompt, createToolCallParser, estimateTokens } from '../protocol/tools.js';
import { createCallRepair } from '../protocol/repair.js';
import { composeInstructions, gatherWorkspace } from '../workspace.js';

const SESSION_ID_BYTES = 4;
const DEFAULT_MAX_CONCURRENT = 1;
const DEFAULT_HEARTBEAT_MS = 15_000;

const newCallId = () => `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
const isAbort = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
/** Words with their trailing whitespace; used to replay a buffered answer as a stream. */
const replayPieces = (text) => text.match(/\S+\s*|\s+/g) ?? [];

/** Replays a finished answer, paced when the provider config asks for it. */
async function replay(answer, config, stream, signal, push) {
  const pieces = replayPieces(answer);
  const size = stream ? Math.max(1, Number(config.streamWordsPerChunk) || 1) : 1;
  const chunks = Math.ceil(pieces.length / size);
  const delay = stream && chunks > 0
    ? Math.min(Number(config.streamChunkDelayMs) || 0, (Number(config.streamMaxDurationMs) || Infinity) / chunks)
    : 0;
  for (let i = 0; i < pieces.length && !signal?.aborted; i += size) {
    push(pieces.slice(i, i + size).join(''));
    if (delay >= 1) await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/**
 * Resolves the model and renders the single prompt the provider will receive.
 * Shared by chat requests and token counting so both see exactly the same text.
 */
export function prepareRequest(state, request, { dataDir, adapters } = {}) {
  const target = resolveModel(state, request.model);
  const workspace = dataDir ? gatherWorkspace(dataDir, target.provider, state.global, target.config) : { memory: '', skills: '' };
  // "if_missing": the saved prompts apply only when the client sends no system prompt of its own.
  const skipSaved = target.config.instructionsMode === 'if_missing' && String(request.system ?? '').trim() !== '';
  const systemPrompt = skipSaved ? '' : composeInstructions({
    globalInstructions: state.global.instructions ?? '',
    providerInstructions: target.config.instructions ?? '',
  }).slice(0, 8000);
  const instructions = composeInstructions({
    globalInstructions: skipSaved ? '' : state.global.instructions ?? '',
    providerInstructions: skipSaved ? '' : target.config.instructions ?? '',
    skillsText: workspace.skills,
  });
  const callStyle = adapters?.[target.provider]?.capabilities.callStyle;
  const budget = Number.isFinite(target.config.promptBudgetChars) ? roomBesideMemory(target.config.promptBudgetChars, workspace.memory) : Infinity;
  const { prompt, stats } = renderPrompt({
    system: request.system,
    instructions,
    messages: request.messages,
    tools: request.tools,
    toolChoice: request.toolChoice,
    responseFormat: request.responseFormat,
    callStyle: target.config.callStyle || callStyle,
    callInstructions: target.config.callInstructions,
    budget,
    maxToolResultChars: target.config.maxToolResultChars,
  });
  return { target, prompt, systemPrompt, memory: workspace.memory, stats, inputTokens: estimateTokens(withMemory(prompt, workspace.memory).length) };
}

function limitsFor(target, adapter) {
  return { maxConcurrent: adapter.capabilities.maxConcurrency ?? DEFAULT_MAX_CONCURRENT, ...(target.config.limits ?? {}) };
}

/**
 * Runs one completion end to end: route -> render -> (chunk) -> provider -> tool parsing -> sink.
 * Throws if nothing has been written yet, so the HTTP layer can answer with a real error status.
 * After output has started, errors are delivered through sink.fail().
 */
export async function runCompletion({ state, adapters, limiters, secrets, activity, request, sink, signal, sessionId, origin = 'api', dataDir }) {
  const startedAt = Date.now();
  const entry = { origin, model: request.model ?? null, provider: null, resolvedModel: null, fallbackFrom: null, status: 'ok' };
  let outputTokens = 0;
  const activeSessionId = sessionId || `sess_${randomBytes(SESSION_ID_BYTES).toString('hex')}`;

  try {
    const prepared = prepareRequest(state, request, { dataDir, adapters });
    const { target } = prepared;
    Object.assign(entry, { provider: target.provider, resolvedModel: target.id, fallbackFrom: target.fallbackFrom, inputTokens: prepared.inputTokens });

    const adapter = adapters[target.provider];
    if (!adapter) throw new ProviderError('provider_unavailable', `No adapter is registered for provider "${target.provider}"`);

    sink.begin({ model: target.id, sessionId: activeSessionId, fallbackFrom: target.fallbackFrom, inputTokens: prepared.inputTokens });

    // Claude Code's one-token startup probe: answer it here instead of opening a browser.
    if (target.config.answerProbes && request.maxTokens === 1) {
      sink.text('.');
      sink.finish({ kind: 'stop', outputTokens: 1 });
      return;
    }

    const managed = adapter.capabilities.managesPipeline === true;
    const pipeline = pipelineOptions(state, target.provider);
    // These adapters split the prompt themselves so that every batch lands in the same chat.
    const ownsChunking = adapter.capabilities.ownsChunking === true;
    const rawParts = splitPrompt(prepared.prompt, managed || ownsChunking ? {} : {
      ...pipeline.chunking,
      maxChars: roomBesideMemory(Number(pipeline.chunking.maxChars) || 4000, prepared.memory, prepared.systemPrompt),
    });
    const wrappedParts = rawParts.map((part, index) => wrapPart(part, index, rawParts.length, pipeline.chunking));
    const providerModel = target.config.models.find((model) => model.id === target.id);
    const wantsReasoning = request.reasoning === true || target.config.exposeReasoning === true;
    const toolNames = request.toolChoice === 'none' ? [] : request.tools.map((tool) => tool.name);

    const parser = createToolCallParser({ toolNames, keepText: target.config.toolKeepText });
    // Some chat pages answer with bare or badly escaped JSON calls, which the parser alone would pass on as text.
    const repair = createCallRepair(request.tools.filter((tool) => toolNames.includes(tool.name)));
    const parse = (delta) => parser.push(repair.push(delta));
    let outputChars = 0;
    let toolCallCount = 0;
    let producedOutput = false;
    let streamedByAdapter = false;
    let tracked = null;
    const held = [];
    const dropTextWithCalls = target.config.toolKeepText === false && toolNames.length > 0;

    const emit = (events) => {
      for (const event of events) {
        producedOutput = true;
        if (event.type === 'text') {
          outputChars += event.text.length;
          sink.text(event.text);
        } else {
          toolCallCount += 1;
          outputChars += JSON.stringify(event.arguments).length;
          sink.toolCall({ id: newCallId(), name: event.name, arguments: event.arguments });
        }
      }
    };

    const askProvider = async (text, index, total) => {
      const isFinal = index === total - 1;
      const hooks = isFinal
        ? {
            onText: (delta) => { streamedByAdapter = true; emit(parse(delta)); },
            onReasoning: (delta) => { if (wantsReasoning) { producedOutput = true; sink.reasoning(delta); } },
          }
        : {}; // acknowledgements of earlier parts are never shown to the caller

      const result = await adapter.complete({
        model: target.id,
        providerModel,
        // Adapters that split or send by themselves add the memory to each message they send.
        prompt: managed || ownsChunking ? text : withSaved(text, prepared.memory, prepared.systemPrompt),
        memory: prepared.memory,
        part: { index, total, isFinal },
        sessionId: activeSessionId,
        config: target.config,
        secrets: secrets.get(target.provider),
        canonical: request,
        wantsReasoning,
        systemPrompt: prepared.systemPrompt,
        chunking: pipeline.chunking,
        externalNotes: tracked?.takeNotes,
        onProgress: tracked?.progress,
      }, hooks, signal);

      const answer = typeof result === 'string' ? result : String(result?.text ?? '');
      if (isFinal && !streamedByAdapter && answer) {
        // The provider could not stream: replay the finished answer in word-sized pieces.
        await replay(answer, target.config, request.stream, signal, (piece) => {
          const events = parse(piece);
          if (dropTextWithCalls) held.push(...events);
          else emit(events);
        });
      }
      return answer;
    };

    const run = () => runBatch(activeSessionId, wrappedParts, askProvider, { ...pipeline.batchSteering, ackPattern: pipeline.chunking.ackPattern });
    const heartbeatMs = request.stream ? Number(target.config.streamHeartbeatMs ?? (ownsChunking ? DEFAULT_HEARTBEAT_MS : 0)) || 0 : 0;
    const heartbeat = heartbeatMs > 0 ? setInterval(() => sink.heartbeat?.(), heartbeatMs) : null;
    try {
      if (managed || ownsChunking) tracked = trackJob(activeSessionId, pipeline.batchSteering.enabled !== false);
      if (managed) {
        await run();
      } else {
        await limiters.forProvider(target.provider, limitsFor(target, adapter)).run(run);
      }
    } finally {
      clearInterval(heartbeat);
      tracked?.done();
    }

    const rest = [...held, ...parser.push(repair.end()), ...parser.end()];
    const called = dropTextWithCalls && (toolCallCount > 0 || rest.some((event) => event.type !== 'text'));
    emit(called ? rest.filter((event) => event.type !== 'text') : rest);
    if (!producedOutput) throw new ProviderError('empty_answer', `${target.provider} returned an empty answer`, { provider: target.provider });

    outputTokens = estimateTokens(outputChars);
    sink.finish({ kind: toolCallCount > 0 ? 'tool' : 'stop', outputTokens });
  } catch (error) {
    if (isAbort(error) || signal?.aborted) {
      entry.status = 'aborted';
      return;
    }
    entry.status = 'error';
    entry.errorCode = error.code ?? 'internal_error';
    if (!sink.started) throw error;
    sink.fail(error);
  } finally {
    activity.add({ ...entry, outputTokens, durationMs: Date.now() - startedAt });
  }
}
