import fs from 'node:fs';
import path from 'node:path';

const MEMORY_DIR = 'memory';
const SKILLS_DIR = 'skills';
const PRESETS_DIR = 'presets';
const MODES = new Set(['shared', 'single', 'off']);

export function resolveScope(globalMode, providerMode) {
  const raw = providerMode && providerMode !== 'inherit' ? providerMode : (globalMode ?? 'shared');
  return MODES.has(raw) ? raw : 'shared';
}

export function memoryFile(dataDir, scope) {
  return path.join(dataDir, MEMORY_DIR, `${scope}.md`);
}

export function skillsDirectory(dataDir, scope) {
  return path.join(dataDir, SKILLS_DIR, scope);
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

export function readMemory(dataDir, scope) {
  return readText(memoryFile(dataDir, scope));
}

export function writeMemory(dataDir, scope, text) {
  const file = memoryFile(dataDir, scope);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(text ?? ''));
}

export function listSkills(dataDir, scope) {
  const dir = skillsDirectory(dataDir, scope);
  try {
    return fs.readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => ({ name, content: readText(path.join(dir, name)) }));
  } catch {
    return [];
  }
}

export function writeSkill(dataDir, scope, name, content) {
  const safe = path.basename(String(name)).replace(/[^\w.-]/g, '');
  const fileName = safe.endsWith('.md') ? safe : `${safe || 'skill'}.md`;
  const dir = skillsDirectory(dataDir, scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), String(content ?? ''));
  return fileName;
}

export function removeSkill(dataDir, scope, name) {
  const file = path.join(skillsDirectory(dataDir, scope), path.basename(String(name)));
  try { fs.unlinkSync(file); } catch { /* missing is fine */ }
}

export function renderSkills(files) {
  return files.map((file) => `## ${file.name.replace(/\.md$/i, '')}\n${file.content.trim()}`).filter((block) => block.length > 3).join('\n\n');
}

export function composeInstructions({ globalInstructions = '', providerInstructions = '', memoryText = '', skillsText = '' } = {}) {
  return [globalInstructions, providerInstructions, memoryText && `Memory:\n${memoryText}`, skillsText && `Skills:\n${skillsText}`]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
}

export function gatherWorkspace(dataDir, provider, global = {}, providerConfig = {}) {
  const memoryMode = resolveScope(global.memory?.mode, providerConfig.memoryMode);
  const skillsMode = resolveScope(global.skills?.mode, providerConfig.skillsMode);
  const memoryScope = memoryMode === 'single' ? provider : 'shared';
  const skillsScope = skillsMode === 'single' ? provider : 'shared';
  return {
    memoryMode,
    skillsMode,
    memory: memoryMode === 'off' ? '' : readMemory(dataDir, memoryScope),
    skills: skillsMode === 'off' ? '' : renderSkills(listSkills(dataDir, skillsScope)),
  };
}

export function snapshotWorkspace(dataDir) {
  const scopes = ['shared', 'copilot', 'googleai', 'metaai'];
  return {
    memory: Object.fromEntries(scopes.map((scope) => [scope, readMemory(dataDir, scope)])),
    skills: Object.fromEntries(scopes.map((scope) => [scope, listSkills(dataDir, scope)])),
  };
}

export function listPresets(dataDir) {
  const dir = path.join(dataDir, PRESETS_DIR);
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

export function savePreset(dataDir, name, payload) {
  const safe = path.basename(String(name)).replace(/[^\w.-]/g, '') || 'preset';
  const dir = path.join(dataDir, PRESETS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${safe}.json`), `${JSON.stringify(payload, null, 2)}\n`);
  return safe;
}

export function loadPreset(dataDir, name) {
  const file = path.join(dataDir, PRESETS_DIR, `${path.basename(String(name))}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
