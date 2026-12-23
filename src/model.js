import { spawn } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Constrained completion gives the model only conversational, read-only actions.
// Prices, attributes, cart edits, approvals and order state always come from code and MCP.
const intents = ['help', 'cuisines', 'popular', 'sweet', 'healthy', 'snack', 'fast', 'cheap', 'unclear'];
const grammar = 'root ::= " " tag\ntag ::= ' + intents.map(intent => JSON.stringify(intent)).join(' | ');
const examples = `Convert each message to the most relevant food recommendation or assistance tag. Choose exactly ONE of: ${intents.join(', ')}.
Message: "Hello"
Tag: unclear
Message: "What can I ask you to do?"
Tag: help
Message: "Let me explore types of food"
Tag: cuisines
Message: "I trust you to pick a meal"
Tag: popular
Message: "I crave a sweet treat after dinner"
Tag: sweet
Message: "Watching my calories"
Tag: healthy
Message: "A bite to munch on"
Tag: snack
Message: "I am in a rush"
Tag: fast
Message: "I want to save money"
Tag: cheap
Message: "Something nice please"
Tag: unclear`;

function complete(socketPath, prompt, grammar, maxTokens) {
  const body = JSON.stringify({ prompt, grammar, temperature: 0, n_predict: maxTokens, cache_prompt: true });
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, method: 'POST', path: '/completion', signal: AbortSignal.timeout(4500),
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(data).content?.trim() : null);
        } catch { resolve(null); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export function startModel(binary, weights) {
  if (!binary || !weights) return null;
  const dir = mkdtempSync(join(tmpdir(), 'twiggy-'));
  const socket = join(dir, 'llm.sock');
  const child = spawn(binary, [
    '--model', weights, '--host', socket, '-ngl', '0', '--no-repack', '--threads', '2', '--threads-batch', '2',
    '--ctx-size', '1024', '--batch-size', '128', '--ubatch-size', '64', '--parallel', '1', '--cache-ram', '0',
    '--sleep-idle-seconds', '90', '--no-webui', '--no-slots', '--log-disable'
  ], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: dir } });
  child.unref();
  let busy = false;
  const stop = () => { if (child.exitCode === null && !child.killed) child.kill(); };
  process.once('exit', stop);
  child.once('error', () => console.warn('Language model failed to start. Using guided choices.'));
  child.once('close', () => {
    process.off('exit', stop);
    try { unlinkSync(socket); } catch { /* The runner also removes its socket on shutdown. */ }
    try { rmdirSync(dir); } catch { /* Leave non-empty directories alone. */ }
    if (!child.killed) console.warn('Language model offline. Using guided choices.');
  });
  // One bounded CPU slot. Never queue up a backlog or block commerce on model failure.
  async function generate(prompt, format, limit) {
    if (busy || child.exitCode !== null || child.killed) return null;
    busy = true;
    try { return await complete(socket, prompt, format, limit); }
    catch { return null; }
    finally { busy = false; }
  }
  return {
    async infer(message, context) {
      const previous = context ? '\nPrevious step: ' + context : '';
      const prompt = examples + previous + '\nMessage: ' + JSON.stringify(message.slice(0, 280)) + '\nTag:';
      const intent = await generate(prompt, grammar, 8);
      return intents.includes(intent) ? intent : null;
    },
    async recommend(message, names) {
      // Generate a recommendation grounded in this turn's eligible dishes. Never include descriptions.
      if (!names.length || !names.every(name => /^[a-zA-Z0-9 ()-]{1,80}$/.test(name))) return null;
      const starters = ['I’d try ', 'My pick is ', 'You might like ', 'I’d go with '];
      const prompt = 'Choose the dish that best fits this request. Recommend just one of the listed choices.\n' +
        'Request: ' + JSON.stringify(message.slice(0, 280)) + '\nChoices: ' + JSON.stringify(names) + '\nRecommendation:';
      const format = 'root ::= " " start dish "."\nstart ::= ' + starters.map(s => JSON.stringify(s)).join(' | ') +
        '\ndish ::= ' + names.map(s => JSON.stringify(s)).join(' | ');
      const sentence = await generate(prompt, format, 32);
      return starters.some(s => names.some(name => sentence === s + name + '.')) ? sentence : null;
    },
    stop
  };
}
