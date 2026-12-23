import { randomBytes, randomUUID } from 'node:crypto';
import { resolveModel, pipelineOptions } from '../router.js';
import { ProviderError } from '../errors.js';
import { splitPrompt, wrapPart } from '../pipeline/promptChunker.js';
import { runBatch } from '../pipeline/batchSteering.js';
import { renderPrompt, createToolCallParser, estimateTokens } from '../protocol/tools.js';
import { composeInstructions, gatherWorkspace } from '../workspace.js';

const SESSION_ID_BYTES = 4;
const DEFAULT_MAX_CONCURRENT = 1;

const newCallId = () => `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
const isAbort = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
/** Words with their trailing whitespace; used to replay a buffered answer as a stream. */
const replayPieces = (text) => text.match(/\S+\s*|\s+/g) ?? [];

/**
 * Resolves the model and renders the single prompt the provider will receive.
 * Shared by chat requests and token counting so both see exactly the same text.
 */
export function prepareRequest(state, request, { dataDir } = {}) {
  const target = resolveModel(state, request.model);
  const workspace = dataDir ? gatherWorkspace(dataDir, target.provider, state.global, target.config) : { memory: '', skills: '' };
  const instructions = composeInstructions({
    globalInstructions: state.global.instructions ?? '',
    providerInstructions: target.config.instructions ?? '',
    memoryText: workspace.memory,
    skillsText: workspace.skills,
  });
  const budget = Number.isFinite(target.config.promptBudgetChars) ? target.config.promptBudgetChars : Infinity;
  const { prompt, stats } = renderPrompt({
    system: request.system,
    instructions,
    messages: request.messages,
    tools: request.tools,
    toolChoice: request.toolChoice,
    responseFormat: request.responseFormat,
    budget,
  });
  return { target, prompt, stats, inputTokens: estimateTokens(prompt.length) };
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
    const prepared = prepareRequest(state, request, { dataDir });
    const { target } = prepared;
    Object.assign(entry, { provider: target.provider, resolvedModel: target.id, fallbackFrom: target.fallbackFrom, inputTokens: prepared.inputTokens });

    const adapter = adapters[target.provider];
    if (!adapter) throw new ProviderError('provider_unavailable', `No adapter is registered for provider "${target.provider}"`);

    sink.begin({ model: target.id, sessionId: activeSessionId, fallbackFrom: target.fallbackFrom, inputTokens: prepared.inputTokens });

    const pipeline = pipelineOptions(state, target.provider);
    const rawParts = splitPrompt(prepared.prompt, pipeline.chunking);
    const wrappedParts = rawParts.map((part, index) => wrapPart(part, index, rawParts.length, pipeline.chunking));
    const providerModel = target.config.models.find((model) => model.id === target.id);
    const wantsReasoning = request.reasoning === true || target.config.exposeReasoning === true;
    const toolNames = request.toolChoice === 'none' ? [] : request.tools.map((tool) => tool.name);

    const parser = createToolCallParser({ toolNames });
    let outputChars = 0;
    let toolCallCount = 0;
    let producedOutput = false;
    let streamedByAdapter = false;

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
            onText: (delta) => { streamedByAdapter = true; emit(parser.push(delta)); },
            onReasoning: (delta) => { if (wantsReasoning) { producedOutput = true; sink.reasoning(delta); } },
          }
        : {}; // acknowledgements of earlier parts are never shown to the caller

      const result = await adapter.complete({
        model: target.id,
        providerModel,
        prompt: text,
        part: { index, total, isFinal },
        sessionId: activeSessionId,
        config: target.config,
        secrets: secrets.get(target.provider),
        canonical: request,
        wantsReasoning,
      }, hooks, signal);

      const answer = typeof result === 'string' ? result : String(result?.text ?? '');
      if (isFinal && !streamedByAdapter && answer) {
        // The provider could not stream: replay the finished answer in word-sized pieces.
        for (const piece of replayPieces(answer)) emit(parser.push(piece));
      }
      return answer;
    };

    const limiter = limiters.forProvider(target.provider, limitsFor(target, adapter));
    await limiter.run(() => runBatch(activeSessionId, wrappedParts, askProvider, { ...pipeline.batchSteering, ackPattern: pipeline.chunking.ackPattern }));

    emit(parser.end());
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
