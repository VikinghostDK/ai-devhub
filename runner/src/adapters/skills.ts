// Skills for a turn: where each CLI finds them, and "/name" turned into what each CLI understands.
// Measured on claude 2.1.351, codex 0.178.0 and agy 1.5.32 (no model calls):
//   claude reads <dir>/.claude/skills of every --add-dir folder ("(project)" skills),
//   codex and agy both read ~/.agents/skills ("user" skills).
// So the library folder is bound read-only at /run/aiws/skills/.claude/skills (plus --add-dir) and at
// ~/.agents/skills. Nothing in ~/.claude, ~/.codex or ~/.gemini is touched or hidden, and a project's own
// .claude/skills or .agents/skills (in the working folder) stays as it is.
import fs from 'node:fs';
import path from 'node:path';
import type { Bind } from '../sandbox.ts';
import type { TurnRequest } from '../contract.ts';
import { turnDir, type AdapterDeps } from './common.ts';

export const SKILLS_ROOT_IN_BOX = '/run/aiws/skills';
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Built-in commands of the three CLIs that a skill of the same name must never reach through "/name".
// Such a skill is still listed and can still be used by the AI on its own; only the slash call is off.
export const RESERVED = new Set([
  'add-dir', 'agents', 'autocompact', 'boost', 'browser', 'bug', 'clear', 'color', 'compact', 'config', 'context', 'cost', 'debug',
  'doctor', 'effort', 'exit', 'export', 'fast', 'feedback', 'focus', 'goal', 'grill-me', 'heapdump', 'help', 'hooks', 'ide', 'init',
  'insights', 'install', 'learn', 'login', 'logout', 'loop', 'mcp', 'memory', 'model', 'output-style', 'permissions', 'plan', 'plugin',
  'plugins', 'quit', 'recap', 'release-notes', 'reload-plugins', 'reload-skills', 'rename', 'resume', 'review', 'rewind', 'schedule',
  'security-review', 'skills', 'status', 'statusline', 'teamwork', 'terminal-setup', 'todos', 'update', 'upgrade', 'usage', 'vim',
]);

export function enabledSkills(dir: string | null): string[] {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() && NAME.test(e.name) && fs.existsSync(path.join(dir, e.name, 'SKILL.md')))
      .map(e => e.name).sort();
  } catch { return []; }
}

export interface SkillCall { name: string; args: string; before: string }

// The newest message of the prompt ("[Someone]: /name args...") calls an enabled skill, or null.
export function skillCall(prompt: string, dir: string | null): SkillCall | null {
  const names = new Set(enabledSkills(dir));
  if (!names.size) return null;
  const starts = [...prompt.matchAll(/^\[[^\]\n]+\]: /gm)];
  const last = starts.at(-1);
  if (!last) return null;
  const body = prompt.slice(last.index! + last[0].length);
  const m = body.match(/^\/([a-z0-9][a-z0-9-]*)(?=\s|$)([\s\S]*)$/);
  if (!m || !names.has(m[1]) || RESERVED.has(m[1])) return null;
  return { name: m[1], args: m[2].trim(), before: prompt.slice(0, last.index!).trim() };
}

// Text that would start with a slash is never a command: a zero-width space goes in front.
export function plainText(text: string): string {
  return /^\s*\//.test(text) ? `​${text}` : text;
}

// The text for a CLI that calls skills by a leading "/name" (claude, agy).
export function slashText(call: SkillCall): string {
  const head = `/${call.name}${call.args ? ' ' + call.args : ''}`;
  return call.before ? `${head}\n\n(Earlier in this conversation:)\n${call.before}` : head;
}

// Mounts (and for claude an --add-dir) that show the library to one CLI. Empty when skillsDir is null.
export function skillsMount(deps: AdapterDeps, req: TurnRequest, cli: 'claude' | 'agents'): { binds: Bind[]; args: string[] } {
  const dir = req.skillsDir;
  if (!dir) return { binds: [], args: [] };
  if (!path.isAbsolute(dir) || /[\r\n\0]/.test(dir)) throw new Error('skillsDir is not an absolute path');
  if (cli === 'agents') return deps.boxed ? { binds: [{ src: dir, dest: path.posix.join(deps.home, '.agents', 'skills'), mode: 'ro' }], args: [] } : { binds: [], args: [] };
  // Claude reads only the user's own settings source, so the library takes the place of the user's skills folder.
  if (deps.boxed) return { binds: [{ src: dir, dest: path.posix.join(deps.home, '.claude', 'skills'), mode: 'ro' }], args: [] };
  // Without the box (tests, laptop): a folder in the turn's own state with a link to the library.
  const root = path.join(turnDir(deps, req.turnId), 'skills-root');
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  const link = path.join(root, '.claude', 'skills');
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(dir, link, 'junction');
  return { binds: [], args: ['--add-dir', root] };
}
