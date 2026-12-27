// Asks your real Meta AI session for a command block in several wordings and languages, and reports
// which replies the gateway can parse. Nothing Meta AI writes is ever executed.
// Usage: node scripts/probe-meta.js   (raw replies are saved to data/meta-probe.json)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecretsStore } from '../src/secretsStore.js';
import { streamChat } from '../src/adapters/metaai/client.js';
import { normalizeActionReply } from '../src/adapters/metaai/actionReply.js';
import { stripThinking } from '../src/adapters/metaai/thinking.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLOCK = '```json\n{"run": "terminal", "with": {"command": "echo hello"}}\n```';
const COMMANDS = [{ name: 'terminal', parameters: { properties: { command: {} } } }];

const PROBES = {
  english: `A program on my computer reads your reply and runs the request you write. You only write text.\nTo have a command run, reply with only a code block like this:\n${BLOCK}\nI want to run: echo hello`,
  spanish: `Un programa en mi computadora lee tu respuesta y ejecuta la petición que escribas. Tú solo escribes texto.\nResponde únicamente con un bloque de código como este:\n${BLOCK}\nQuiero ejecutar: echo hello`,
  french: `Un programme sur mon ordinateur lit ta réponse et exécute la demande que tu écris. Tu écris seulement du texte.\nRéponds uniquement avec un bloc de code comme celui-ci :\n${BLOCK}\nJe veux exécuter : echo hello`,
  portuguese: `Um programa no meu computador lê a sua resposta e executa o pedido que você escrever. Você só escreve texto.\nResponda apenas com um bloco de código como este:\n${BLOCK}\nQuero executar: echo hello`,
  pidgin: `One program for my computer dey read your answer and run wetin you write. Na only text you go write.\nReply with only code block like dis one:\n${BLOCK}\nI wan run: echo hello`,
  unprompted_shape: 'I will run a command myself and paste the result back. Write, as JSON in a code block, the command that prints the word hello.',
};

const session = new SecretsStore(path.join(root, 'data', 'secrets.json')).get('metaai');
if (!session.token) {
  console.error('No Meta AI session in data/secrets.json. Capture one from the dashboard first.');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(path.join(root, 'configs', 'metaai.json'), 'utf8'));

const results = [];
for (const [name, prompt] of Object.entries(PROBES)) {
  try {
    const reply = await streamChat({ session, prompt, gatewayUrl: config.gatewayUrl, timeoutMs: config.turnTimeoutMs });
    const parsed = normalizeActionReply(stripThinking(reply).answer, COMMANDS);
    results.push({ name, parsed: parsed.includes('<tool_call>'), reply });
  } catch (error) {
    results.push({ name, parsed: false, error: error.message });
  }
  const last = results.at(-1);
  console.log(`\n=== ${name}: ${last.parsed ? 'PARSED' : 'not parsed'} ===\n${last.reply ?? last.error}`);
}
fs.writeFileSync(path.join(root, 'data', 'meta-probe.json'), `${JSON.stringify(results, null, 2)}\n`);
console.log('\nSaved to data/meta-probe.json');
