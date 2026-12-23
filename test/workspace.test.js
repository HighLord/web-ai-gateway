import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  composeInstructions, resolveScope, gatherWorkspace, writeMemory, writeSkill,
  savePreset, loadPreset, listPresets,
} from '../src/workspace.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'webappsai-ws-'));

test('composeInstructions stacks master prompt, per-model prompt, memory and skills', () => {
  const text = composeInstructions({
    globalInstructions: 'Be brief.',
    providerInstructions: 'Use tables.',
    memoryText: 'User likes Lagos time.',
    skillsText: '## search\nLook things up.',
  });
  assert.match(text, /Be brief/);
  assert.match(text, /Use tables/);
  assert.match(text, /Memory:/);
  assert.match(text, /Lagos/);
  assert.match(text, /Skills:/);
});

test('resolveScope: provider single/off wins over shared; inherit follows global', () => {
  assert.equal(resolveScope('shared', 'single'), 'single');
  assert.equal(resolveScope('shared', 'off'), 'off');
  assert.equal(resolveScope('single', 'inherit'), 'single');
  assert.equal(resolveScope('shared', undefined), 'shared');
});

test('gatherWorkspace reads shared or per-provider memory and skills from data/', () => {
  const dir = tmp();
  try {
    writeMemory(dir, 'shared', 'shared note');
    writeMemory(dir, 'copilot', 'copilot note');
    writeSkill(dir, 'shared', 'common.md', 'shared skill');
    writeSkill(dir, 'copilot', 'copilot.md', 'copilot skill');
    const shared = gatherWorkspace(dir, 'copilot', { memory: { mode: 'shared' }, skills: { mode: 'shared' } }, {});
    assert.equal(shared.memory, 'shared note');
    assert.match(shared.skills, /shared skill/);
    const single = gatherWorkspace(dir, 'copilot', { memory: { mode: 'shared' }, skills: { mode: 'shared' } }, { memoryMode: 'single', skillsMode: 'single' });
    assert.equal(single.memory, 'copilot note');
    assert.match(single.skills, /copilot skill/);
    const off = gatherWorkspace(dir, 'copilot', { memory: { mode: 'off' }, skills: { mode: 'off' } }, {});
    assert.equal(off.memory, '');
    assert.equal(off.skills, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('presets save and load JSON snapshots without secrets', () => {
  const dir = tmp();
  try {
    const name = savePreset(dir, 'evening', { global: { port: 8089 }, providers: { copilot: { enabled: true } } });
    assert.equal(name, 'evening');
    assert.deepEqual(listPresets(dir), ['evening']);
    assert.equal(loadPreset(dir, 'evening').global.port, 8089);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
