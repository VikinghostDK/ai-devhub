// SQLite storage for one category: conversations, messages, the event log, approvals, files,
// native sessions and MCP servers. Synchronous on purpose: every read and write happens inside
// one tick, so a snapshot and the event cursor always agree.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  Approval, Conversation, FileRef, FileSummary, McpServer, Member, MemoryEntry, Message, Mode, Participant, ProjectMemory, ProviderId, Role, Team, ToolRun,
} from './contract.ts';
import type { StoredTask } from './plan.ts';

export const SCHEMA_VERSION = 15;

export interface StoredEvent { seq: number; conversationId: string; messageId: string | null; event: string; data: unknown }
// root: the folder the file lives in, as an /fs path: "projects/<name>" or "conversations/<id>".
export interface StoredFile extends FileRef { conversationId: string; messageId: string | null; createdAt: number; root: string }
export interface StoredTrash { id: string; name: string; from: string; kind: 'folder' | 'file' | 'link'; size: number; deletedAt: number }
export interface StoredApproval extends Approval { nativeId: string }
// note: only why it is held; what happens with one that waits is worked out by the engine.
export interface StoredWaiting { id: string; conversationId: string; text: string; files: string[]; image: 'chatgpt' | 'gemini' | null; state: 'waiting' | 'handed' | 'held'; note: string | null; createdAt: number }
export interface NativeSession { sessionId: string | null; lastRev: number }
export interface StoredMessage extends Message { n: number }
export interface McpEntry {
  server: McpServer; enabled: boolean; kind: 'command' | 'url' | 'builtin'; conn: string; rev: number;
  state: 'unchecked' | 'ready' | 'needs_login' | 'failed'; detail: string | null; tools: { name: string; description: string }[];
}
export interface StoredServer {
  name: string; host: string; port: number; user: string; jump: string | null; note: string; publicKey: string;
  fingerprint: string | null; hostKeys: string[]; scanned: { fingerprint: string; key: string } | null;
  state: 'new' | 'unconfirmed' | 'ready' | 'failed'; detail: string | null; address: string | null; opened: string | null;
  opening?: string | null;     // opened for a check that is still running
  createdAt: number;
}
// One file of a review. mode: its permissions before; state: what the file was right after the turn (JSON), null when deleted.
export interface StoredChange extends FileSummary { before: string | null; after: string | null; mode: number | null; state: string | null }
export interface StoredReview {
  messageId: string; conversationId: string; folder: string; branch: string | null; partial: boolean; remote: boolean; createdAt: number;
}

type Row = Record<string, any>;

const DELTA_EVENTS = ['text', 'thinking'];

// Version 1, as first shipped. Never edit: later versions are steps on top of it.
const SCHEMA_V1 = `
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, mode TEXT NOT NULL, rounds INTEGER NOT NULL,
    participants TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE messages (
    n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    author TEXT NOT NULL, model TEXT, text TEXT NOT NULL DEFAULT '', thinking TEXT NOT NULL DEFAULT '',
    tools TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, note TEXT,
    created_at INTEGER NOT NULL, finished_at INTEGER);
  CREATE INDEX messages_conv ON messages(conversation_id, n);
  CREATE INDEX messages_status ON messages(status);
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id TEXT, event TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX events_conv ON events(conversation_id, seq);
  CREATE INDEX events_msg ON events(message_id, event);
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    detail TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, native_id TEXT NOT NULL);
  CREATE INDEX approvals_conv ON approvals(conversation_id);
  CREATE INDEX approvals_state ON approvals(state);
  CREATE TABLE files (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id TEXT, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX files_conv ON files(conversation_id, name);
  CREATE INDEX files_msg ON files(message_id);
  CREATE TABLE native_sessions (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL, session_id TEXT, last_rev INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, provider));
  CREATE TABLE mcp (name TEXT PRIMARY KEY, config TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1)
`;

// Version 2: projects, bypass, the folder each file lives in, and the trash.
const SCHEMA_V2 = `
  ALTER TABLE conversations ADD COLUMN project TEXT;
  ALTER TABLE conversations ADD COLUMN bypass INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX conversations_project ON conversations(project);
  ALTER TABLE files ADD COLUMN root TEXT;
  UPDATE files SET root = 'conversations/' || conversation_id WHERE root IS NULL;
  CREATE INDEX files_root ON files(root, name);
  CREATE TABLE trash (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, from_path TEXT NOT NULL, kind TEXT NOT NULL,
    size INTEGER NOT NULL, deleted_at INTEGER NOT NULL)
`;

// Version 3: other servers, connected per conversation.
//   fingerprint: the host key shown (awaiting confirmation) or pinned; host_keys: pinned "type base64" lines;
//   scanned: {fingerprint, key} read but not yet confirmed; address: where ssh connects (a private IPv4 is pinned);
//   opened: "ip:port" opened in the firewall for this server.
const SCHEMA_V3 = `
  ALTER TABLE conversations ADD COLUMN servers TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE native_sessions ADD COLUMN servers_seen TEXT;
  CREATE TABLE servers (
    name TEXT PRIMARY KEY, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL, jump TEXT,
    note TEXT NOT NULL DEFAULT '', public_key TEXT NOT NULL, fingerprint TEXT, host_keys TEXT NOT NULL DEFAULT '[]',
    scanned TEXT, state TEXT NOT NULL, detail TEXT, address TEXT, opened TEXT, created_at INTEGER NOT NULL)
`;

// Version 4: a project in the trash detaches its conversations (project_trash = the trash id);
// folder_note: a line for an AI's next prompt after its working folder moved.
const SCHEMA_V4 = `
  ALTER TABLE conversations ADD COLUMN project_trash TEXT;
  ALTER TABLE native_sessions ADD COLUMN folder_note TEXT
`;

// Version 5: any MCP server. config keeps the names of env and headers only; their values live in a 0600 file.
const SCHEMA_V5 = `
  ALTER TABLE mcp ADD COLUMN kind TEXT NOT NULL DEFAULT 'command';
  ALTER TABLE mcp ADD COLUMN state TEXT NOT NULL DEFAULT 'unchecked';
  ALTER TABLE mcp ADD COLUMN detail TEXT;
  ALTER TABLE mcp ADD COLUMN tools TEXT NOT NULL DEFAULT '[]'
`;

// Version 6: skills (their files live in data/skills/<name>).
const SCHEMA_V6 = `
  CREATE TABLE skills (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, source TEXT, updated_at INTEGER NOT NULL)
`;

// Version 7: the size of raster images, read from their header when stored (older rows stay null).
const SCHEMA_V7 = `
  ALTER TABLE files ADD COLUMN width INTEGER;
  ALTER TABLE files ADD COLUMN height INTEGER
`;

// Version 8: an MCP entry's connection id (new for every entry, never reused) and revision
// (up on every change), which secrets, sign-ins, refreshes and checks are bound to; a skill's reviewed version.
const SCHEMA_V8 = `
  ALTER TABLE mcp ADD COLUMN conn TEXT;
  ALTER TABLE mcp ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
  UPDATE mcp SET conn = lower(hex(randomblob(16))) WHERE conn IS NULL;
  ALTER TABLE skills ADD COLUMN reviewed_version TEXT
`;

// Version 9: a firewall opening made only for a running check, closed again unless the
// check ends ready; recorded so that a crash or restart can close it.
// pending_closes: an opening counts as closed only when the helper said so; until then it is retried.
const SCHEMA_V9 = `
  ALTER TABLE servers ADD COLUMN opening TEXT;
  CREATE TABLE pending_closes (ip_port TEXT PRIMARY KEY, since INTEGER NOT NULL)
`;

// Version 10 (step 3): what part of a turn a message is (compare, lead), the group it belongs to, and for
// a colleague's advice who asked and what.
const SCHEMA_V10 = `
  ALTER TABLE messages ADD COLUMN part TEXT NOT NULL DEFAULT 'answer';
  ALTER TABLE messages ADD COLUMN group_id TEXT;
  ALTER TABLE messages ADD COLUMN asked_by TEXT;
  ALTER TABLE messages ADD COLUMN question TEXT
`;

// Version 11 (team mode): a conversation's members; who wrote a message in a team (member, role) and, for a
// member's work, its task and who assigned it; the member an approval belongs to; the person's own roles (and
// the briefs of the built-in ones they changed), and saved teams. Existing rows keep NULL / '[]': untouched.
const SCHEMA_V11 = `
  ALTER TABLE conversations ADD COLUMN members TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE messages ADD COLUMN member TEXT;
  ALTER TABLE messages ADD COLUMN role TEXT;
  ALTER TABLE messages ADD COLUMN task TEXT;
  ALTER TABLE messages ADD COLUMN assigned_by TEXT;
  ALTER TABLE messages ADD COLUMN changed TEXT;
  ALTER TABLE approvals ADD COLUMN member TEXT;
  CREATE TABLE roles (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, brief TEXT NOT NULL, writes INTEGER NOT NULL, builtin INTEGER NOT NULL,
    created_at INTEGER NOT NULL);
  CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, members TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)
`;

// Version 12: project memory. owner: "projects/<name>", or "trash/<trash id>" while the project is in the trash,
// so a new project with the same name never meets it.
const SCHEMA_V12 = `
  CREATE TABLE project_memory (owner TEXT PRIMARY KEY, revision TEXT NOT NULL, entries TEXT NOT NULL)
`;

// Version 13: what each answer changed (changes.ts). folder: the working folder's device and inode, so that an undo
// never lands in another folder; bytes: the text stored, for the limit on all of it. Gone with the message.
const SCHEMA_V13 = `
  CREATE TABLE reviews (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    folder TEXT NOT NULL, branch TEXT, partial INTEGER NOT NULL, remote INTEGER NOT NULL,
    bytes INTEGER NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX reviews_conv ON reviews(conversation_id, created_at);
  CREATE TABLE review_files (
    message_id TEXT NOT NULL REFERENCES reviews(message_id) ON DELETE CASCADE,
    path TEXT NOT NULL, status TEXT NOT NULL, member TEXT, additions INTEGER, deletions INTEGER,
    is_binary INTEGER NOT NULL, restored INTEGER NOT NULL DEFAULT 0,
    text_before TEXT, text_after TEXT, mode INTEGER, state TEXT,
    PRIMARY KEY (message_id, path))
`;

// Version 14: the tasks a team's lead hands out (plan.ts). stage, started, told, result_id and findings_id are the
// runner's own, for going on later. Older answers have none. Gone with the conversation.
const SCHEMA_V14 = `
  CREATE TABLE team_tasks (
    n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL, title TEXT NOT NULL, task TEXT NOT NULL, member TEXT NOT NULL, after_ids TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, resets_at INTEGER, review TEXT, message_ids TEXT NOT NULL,
    created_at INTEGER NOT NULL, finished_at INTEGER,
    writes INTEGER NOT NULL, stage TEXT NOT NULL, started INTEGER NOT NULL, told INTEGER NOT NULL,
    result_id TEXT, findings_id TEXT);
  CREATE INDEX team_tasks_conv ON team_tasks(conversation_id, n);
  CREATE INDEX team_tasks_state ON team_tasks(state)
`;

// Messages written while an answer ran, and where in an answer one was read.
const SCHEMA_V15 = `
  CREATE TABLE waiting (
    n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    text TEXT NOT NULL, files TEXT NOT NULL, image TEXT, state TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL);
  CREATE INDEX waiting_conv ON waiting(conversation_id, n);
  ALTER TABLE messages ADD COLUMN into_id TEXT;
  ALTER TABLE messages ADD COLUMN into_at INTEGER
`;

export const MIGRATIONS = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14, SCHEMA_V15]; // MIGRATIONS[i] takes a database from version i to i + 1

export class Store {
  db: DatabaseSync;
  private depth = 0;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.prepare('PRAGMA journal_mode = WAL').get();
    this.sql('PRAGMA synchronous = NORMAL');
    this.sql('PRAGMA busy_timeout = 5000');
    this.sql('PRAGMA foreign_keys = ON');
    this.migrate();
  }

  // One statement at a time through prepare(), so no multi-statement string is ever run.
  private sql(statement: string): void {
    this.db.prepare(statement).run();
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  journalMode(): string {
    return String((this.db.prepare('PRAGMA journal_mode').get() as Row).journal_mode);
  }

  schemaVersion(): number {
    const row = this.db.prepare('SELECT version FROM schema_version').get() as Row | undefined;
    return row ? Number(row.version) : 0;
  }

  private migrate(): void {
    this.sql('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const v = this.schemaVersion();
    if (v > SCHEMA_VERSION) throw new Error(`database schema ${v} is newer than this runner (${SCHEMA_VERSION})`);
    if (v === SCHEMA_VERSION) return;
    this.tx(() => {
      for (let i = v; i < SCHEMA_VERSION; i++) {
        for (const stmt of MIGRATIONS[i].split(';')) if (stmt.trim()) this.sql(stmt);
      }
      this.sql('DELETE FROM schema_version');
      this.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
    });
  }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.sql('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      this.sql('COMMIT');
      return out;
    } catch (err) {
      this.depth--;
      this.sql('ROLLBACK');
      throw err;
    }
  }

  // ---- conversations ------------------------------------------------------------------------
  private toConversation(r: Row): Conversation {
    return {
      id: r.id, title: r.title, mode: r.mode as Mode, rounds: Number(r.rounds),
      participants: JSON.parse(r.participants) as Participant[], archived: !!r.archived,
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), busy: false,
      project: r.project ?? null, bypass: !!r.bypass, servers: JSON.parse(r.servers ?? '[]') as string[], via: [],
      members: JSON.parse(r.members ?? '[]') as Member[],
      // Known from the row itself; a folder that is gone without the trash is for the engine to see.
      ...(r.project && r.project_trash ? { projectDetached: true as const } : {}),
    };
  }

  insertConversation(c: Conversation): void {
    this.db.prepare(`INSERT INTO conversations (id, title, mode, rounds, participants, archived, created_at, updated_at, project, bypass, servers, members)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, c.title, c.mode, c.rounds, JSON.stringify(c.participants),
      c.archived ? 1 : 0, c.createdAt, c.updatedAt, c.project ?? null, c.bypass ? 1 : 0, JSON.stringify(c.servers ?? []),
      JSON.stringify(c.members ?? []));
  }

  getConversation(id: string): Conversation | null {
    const r = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toConversation(r) : null;
  }

  updateConversation(id: string, f: Partial<Pick<Conversation, 'title' | 'mode' | 'rounds' | 'participants' | 'archived' | 'updatedAt' | 'project' | 'bypass' | 'servers' | 'members'>>): void {
    const sets: string[] = [];
    const vals: any[] = [];
    if (f.title !== undefined) { sets.push('title = ?'); vals.push(f.title); }
    if (f.mode !== undefined) { sets.push('mode = ?'); vals.push(f.mode); }
    if (f.rounds !== undefined) { sets.push('rounds = ?'); vals.push(f.rounds); }
    if (f.participants !== undefined) { sets.push('participants = ?'); vals.push(JSON.stringify(f.participants)); }
    if (f.archived !== undefined) { sets.push('archived = ?'); vals.push(f.archived ? 1 : 0); }
    if (f.updatedAt !== undefined) { sets.push('updated_at = ?'); vals.push(f.updatedAt); }
    if (f.project !== undefined) { sets.push('project = ?'); vals.push(f.project); }
    if (f.bypass !== undefined) { sets.push('bypass = ?'); vals.push(f.bypass ? 1 : 0); }
    if (f.servers !== undefined) { sets.push('servers = ?'); vals.push(JSON.stringify(f.servers)); }
    if (f.members !== undefined) { sets.push('members = ?'); vals.push(JSON.stringify(f.members)); }
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  countMessages(conversationId: string): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?').get(conversationId) as Row).c);
  }

  conversationIdsInProject(project: string): string[] {
    return (this.db.prepare('SELECT id FROM conversations WHERE project = ? AND project_trash IS NULL').all(project) as Row[]).map((r) => r.id);
  }

  projectTrash(conversationId: string): string | null {
    const r = this.db.prepare('SELECT project_trash FROM conversations WHERE id = ?').get(conversationId) as Row | undefined;
    return r?.project_trash ?? null;
  }

  // ---- project memory -----------------------------------------------------------------------
  // A project from before version 12, or a folder that appeared by itself, gets its empty row when first read:
  // its revision must stay the same until something changes.
  projectMemory(project: string): ProjectMemory {
    const owner = `projects/${project}`;
    this.db.prepare("INSERT INTO project_memory (owner, revision, entries) VALUES (?, ?, '[]') ON CONFLICT (owner) DO NOTHING").run(owner, randomUUID());
    const r = this.db.prepare('SELECT revision, entries FROM project_memory WHERE owner = ?').get(owner) as Row;
    return { revision: r.revision, entries: JSON.parse(r.entries) as MemoryEntry[] };
  }

  // Replaces everything; null when the revision is not the current one.
  putProjectMemory(project: string, revision: string, entries: MemoryEntry[]): ProjectMemory | null {
    const next = randomUUID();
    const r = this.db.prepare('UPDATE project_memory SET revision = ?, entries = ? WHERE owner = ? AND revision = ?')
      .run(next, JSON.stringify(entries), `projects/${project}`, revision);
    return Number(r.changes) > 0 ? { revision: next, entries } : null;
  }

  // A new project starts empty, whatever a folder of that name left behind.
  newProjectMemory(project: string): void {
    this.db.prepare('DELETE FROM project_memory WHERE owner = ?').run(`projects/${project}`);
  }

  // Renamed, to the trash or back: the entries follow under a new revision, over anything left at the target.
  private moveMemory(from: string, to: string): void {
    this.db.prepare('DELETE FROM project_memory WHERE owner = ?').run(to);
    this.db.prepare('UPDATE project_memory SET owner = ?, revision = ? WHERE owner = ?').run(to, randomUUID(), from);
  }

  trashProjectMemory(project: string, trashId: string): void {
    this.moveMemory(`projects/${project}`, `trash/${trashId}`);
  }

  // A project moved or renamed: its conversations, their files, trash entries and memory follow.
  moveProject(from: string, to: string): void {
    this.moveMemory(`projects/${from}`, `projects/${to}`);
    this.db.prepare('UPDATE conversations SET project = ? WHERE project = ? AND project_trash IS NULL').run(to, from);
    this.db.prepare("UPDATE files SET root = ? WHERE root = ?").run(`projects/${to}`, `projects/${from}`);
    this.db.prepare("UPDATE trash SET from_path = ? || substr(from_path, ?) WHERE from_path = ? OR from_path LIKE ? ESCAPE '\\'")
      .run(`projects/${to}`, `projects/${from}`.length + 1, `projects/${from}`, `projects/${from.replace(/[\\%_]/g, (m) => '\\' + m)}/%`);
  }

  detachProject(project: string, trashId: string): string[] {
    const ids = this.conversationIdsInProject(project);
    this.db.prepare('UPDATE conversations SET project_trash = ? WHERE project = ? AND project_trash IS NULL').run(trashId, project);
    return ids;
  }

  reattachProject(trashId: string, name: string): { id: string; from: string }[] {
    this.moveMemory(`trash/${trashId}`, `projects/${name}`);
    const rows = this.db.prepare('SELECT id, project FROM conversations WHERE project_trash = ?').all(trashId) as Row[];
    for (const r of rows) {
      this.db.prepare('UPDATE conversations SET project = ?, project_trash = NULL WHERE id = ?').run(name, r.id);
      this.db.prepare('UPDATE files SET root = ? WHERE conversation_id = ? AND root = ?').run(`projects/${name}`, r.id, `projects/${r.project}`);
    }
    return rows.map((r) => ({ id: r.id, from: r.project }));
  }

  clearProjectTrash(conversationId: string): void {
    this.db.prepare('UPDATE conversations SET project_trash = NULL WHERE id = ?').run(conversationId);
  }

  folderNote(conversationId: string, provider: ProviderId): string | null {
    const r = this.db.prepare('SELECT folder_note FROM native_sessions WHERE conversation_id = ? AND provider = ?').get(conversationId, provider) as Row | undefined;
    return r?.folder_note ?? null;
  }

  setFolderNote(conversationId: string, provider: ProviderId, note: string | null): void {
    this.db.prepare('UPDATE native_sessions SET folder_note = ? WHERE conversation_id = ? AND provider = ?').run(note, conversationId, provider);
  }

  sessionsOf(conversationId: string): { provider: ProviderId; sessionId: string | null }[] {
    return (this.db.prepare('SELECT provider, session_id FROM native_sessions WHERE conversation_id = ?').all(conversationId) as Row[])
      .map((r) => ({ provider: r.provider, sessionId: r.session_id ?? null }));
  }

  conversationsInProject(project: string): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM conversations WHERE project = ? AND project_trash IS NULL').get(project) as Row).c);
  }

  deleteConversation(id: string): void {
    this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  }

  listConversations(q: string, archived: boolean): Conversation[] {
    const like = '%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
    const rows = q
      ? this.db.prepare(`SELECT * FROM conversations c WHERE archived = ? AND (title LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.text LIKE ? ESCAPE '\\'))
          ORDER BY updated_at DESC, rowid DESC`).all(archived ? 1 : 0, like, like)
      : this.db.prepare('SELECT * FROM conversations WHERE archived = ? ORDER BY updated_at DESC, rowid DESC').all(archived ? 1 : 0);
    return (rows as Row[]).map((r) => this.toConversation(r));
  }

  // ---- messages -----------------------------------------------------------------------------
  // While a message runs, its text lives in its delta events (appending to the row on every flush
  // would rewrite the whole row each time); materialize() moves it into the row when it ends.
  private toMessage(r: Row): StoredMessage {
    let text: string = r.text;
    let thinking: string = r.thinking;
    if (r.status === 'running' || r.status === 'queued') {
      const d = this.deltaText(r.id);
      text += d.text;
      thinking += d.thinking;
    }
    return {
      n: Number(r.n), id: r.id, conversationId: r.conversation_id, author: r.author, model: r.model ?? null,
      part: r.part ?? 'answer', group: r.group_id ?? null, askedBy: r.asked_by ?? null, question: r.question ?? null,
      member: r.member ?? null, role: r.role ?? null, task: r.task ?? null, assignedBy: r.assigned_by ?? null,
      changed: r.changed == null ? null : JSON.parse(r.changed) as string[],
      into: r.into_id == null ? null : { messageId: r.into_id, at: Number(r.into_at) },
      text, thinking, tools: JSON.parse(r.tools) as ToolRun[], files: this.filesForMessage(r.id),
      status: r.status, note: r.note ?? null, createdAt: Number(r.created_at),
      finishedAt: r.finished_at == null ? null : Number(r.finished_at),
    };
  }

  insertMessage(m: Omit<Message, 'files' | 'part' | 'group' | 'askedBy' | 'question' | 'member' | 'role' | 'task' | 'assignedBy' | 'changed' | 'into'>
    & Partial<Pick<Message, 'part' | 'group' | 'askedBy' | 'question' | 'member' | 'role' | 'task' | 'assignedBy' | 'into'>>): StoredMessage {
    this.db.prepare(`INSERT INTO messages (id, conversation_id, author, model, text, thinking, tools, status, note, created_at, finished_at, part, group_id, asked_by, question, member, role, task, assigned_by, into_id, into_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.id, m.conversationId, m.author, m.model, m.text, m.thinking,
      JSON.stringify(m.tools), m.status, m.note, m.createdAt, m.finishedAt, m.part ?? 'answer', m.group ?? null, m.askedBy ?? null, m.question ?? null,
      m.member ?? null, m.role ?? null, m.task ?? null, m.assignedBy ?? null, m.into?.messageId ?? null, m.into?.at ?? null);
    return this.getMessage(m.id)!;
  }

  getMessage(id: string): StoredMessage | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toMessage(r) : null;
  }

  listMessages(conversationId: string): StoredMessage[] {
    return (this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY n').all(conversationId) as Row[])
      .map((r) => this.toMessage(r));
  }

  private deltaText(messageId: string): { text: string; thinking: string } {
    const rows = this.db.prepare(`SELECT event, json_extract(data, '$.delta') AS d FROM events
      WHERE message_id = ? AND event IN ('text', 'thinking') ORDER BY seq`).all(messageId) as Row[];
    let text = '';
    let thinking = '';
    for (const r of rows) {
      if (r.event === 'text') text += r.d ?? ''; else thinking += r.d ?? '';
    }
    return { text, thinking };
  }

  // Writes the text gathered in delta events into the row, plus any rest that was never sent,
  // and removes the delta events.
  materialize(messageId: string, rest: { text: string; thinking: string } = { text: '', thinking: '' }): void {
    const r = this.db.prepare('SELECT text, thinking FROM messages WHERE id = ?').get(messageId) as Row | undefined;
    if (!r) return;
    const d = this.deltaText(messageId);
    this.db.prepare('UPDATE messages SET text = ?, thinking = ? WHERE id = ?')
      .run(r.text + d.text + rest.text, r.thinking + d.thinking + rest.thinking, messageId);
    this.deleteDeltas(messageId);
  }

  setTools(messageId: string, tools: ToolRun[]): void {
    this.db.prepare('UPDATE messages SET tools = ? WHERE id = ?').run(JSON.stringify(tools), messageId);
  }

  setChanged(messageId: string, changed: string[]): void {
    this.db.prepare('UPDATE messages SET changed = ? WHERE id = ?').run(JSON.stringify(changed), messageId);
  }

  setMessageModel(messageId: string, model: string): void {
    this.db.prepare('UPDATE messages SET model = ? WHERE id = ?').run(model, messageId);
  }

  setMessageStatus(messageId: string, status: Message['status'], note: string | null, finishedAt: number | null): void {
    this.db.prepare('UPDATE messages SET status = ?, note = ?, finished_at = ? WHERE id = ?').run(status, note, finishedAt, messageId);
  }

  // ---- events -------------------------------------------------------------------------------
  addEvent(conversationId: string, messageId: string | null, event: string, data: unknown): StoredEvent {
    const r = this.db.prepare('INSERT INTO events (conversation_id, message_id, event, data) VALUES (?, ?, ?, ?)')
      .run(conversationId, messageId, event, JSON.stringify(data));
    return { seq: Number(r.lastInsertRowid), conversationId, messageId, event, data };
  }

  eventsAfter(conversationId: string, after: number): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq').all(conversationId, after) as Row[])
      .map((r) => ({ seq: Number(r.seq), conversationId: r.conversation_id, messageId: r.message_id, event: r.event, data: JSON.parse(r.data) }));
  }

  deleteDeltas(messageId: string): void {
    this.db.prepare(`DELETE FROM events WHERE message_id = ? AND event IN (${DELTA_EVENTS.map(() => '?').join(',')})`)
      .run(messageId, ...DELTA_EVENTS);
  }

  countDeltas(messageId: string): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS c FROM events WHERE message_id = ? AND event IN ('text', 'thinking')`)
      .get(messageId) as Row).c);
  }

  maxSeq(): number {
    // sqlite_sequence keeps the highest seq ever handed out, even if that row was deleted since.
    const r = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as Row | undefined;
    return r ? Number(r.seq) : 0;
  }

  // ---- approvals ----------------------------------------------------------------------------
  private toApproval(r: Row): StoredApproval {
    return {
      id: r.id, conversationId: r.conversation_id, messageId: r.message_id, provider: r.provider as ProviderId,
      kind: r.kind, title: r.title, detail: r.detail, state: r.state, createdAt: Number(r.created_at), nativeId: r.native_id,
      member: r.member ?? null,
    };
  }

  insertApproval(a: StoredApproval): void {
    this.db.prepare(`INSERT INTO approvals (id, conversation_id, message_id, provider, kind, title, detail, state, created_at, native_id, member)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.id, a.conversationId, a.messageId, a.provider, a.kind, a.title,
      a.detail, a.state, a.createdAt, a.nativeId, a.member ?? null);
  }

  getApproval(id: string): StoredApproval | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toApproval(r) : null;
  }

  setApprovalState(id: string, state: Approval['state']): void {
    this.db.prepare('UPDATE approvals SET state = ? WHERE id = ?').run(state, id);
  }

  approvalsFor(conversationId: string): StoredApproval[] {
    return (this.db.prepare('SELECT * FROM approvals WHERE conversation_id = ? ORDER BY created_at, rowid').all(conversationId) as Row[])
      .map((r) => this.toApproval(r));
  }

  pendingApprovals(messageId?: string): StoredApproval[] {
    const rows = messageId
      ? this.db.prepare("SELECT * FROM approvals WHERE message_id = ? AND state = 'pending'").all(messageId)
      : this.db.prepare("SELECT * FROM approvals WHERE state = 'pending'").all();
    return (rows as Row[]).map((r) => this.toApproval(r));
  }

  // ---- files --------------------------------------------------------------------------------
  private toFile(r: Row): StoredFile {
    return {
      id: r.id, name: r.name, mime: r.mime, size: Number(r.size), conversationId: r.conversation_id,
      messageId: r.message_id ?? null, createdAt: Number(r.created_at), root: r.root ?? `conversations/${r.conversation_id}`,
      width: r.width ?? null, height: r.height ?? null,
    };
  }

  insertFile(f: StoredFile): void {
    this.db.prepare('INSERT INTO files (id, conversation_id, message_id, name, mime, size, created_at, root, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(f.id, f.conversationId, f.messageId, f.name, f.mime, f.size, f.createdAt, f.root ?? `conversations/${f.conversationId}`, f.width ?? null, f.height ?? null);
  }

  getFile(id: string): StoredFile | null {
    const r = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toFile(r) : null;
  }

  // Attachments waiting in private staging (root "staging/<conversation>"), already sent with a message.
  stagedSent(conversationId: string): StoredFile[] {
    return (this.db.prepare('SELECT * FROM files WHERE conversation_id = ? AND root = ? AND message_id IS NOT NULL ORDER BY created_at, rowid')
      .all(conversationId, `staging/${conversationId}`) as Row[]).map((r) => this.toFile(r));
  }

  // Drafts never sent: staged files without a message, older than the cut-off, and not of a message that waits.
  stagedUnsentBefore(cutoff: number): StoredFile[] {
    return (this.db.prepare(`SELECT * FROM files WHERE root LIKE 'staging/%' AND message_id IS NULL AND created_at < ?
      AND id NOT IN (SELECT j.value FROM waiting, json_each(waiting.files) j)`).all(cutoff) as Row[]).map((r) => this.toFile(r));
  }

  placeFile(id: string, root: string, name: string): void {
    this.db.prepare('UPDATE files SET root = ?, name = ? WHERE id = ?').run(root, name, id);
  }

  deleteFile(id: string): void {
    this.db.prepare('DELETE FROM files WHERE id = ?').run(id);
  }

  attachFile(id: string, messageId: string): void {
    this.db.prepare('UPDATE files SET message_id = ? WHERE id = ?').run(messageId, id);
  }

  filesForMessage(messageId: string): FileRef[] {
    return (this.db.prepare('SELECT id, name, mime, size, width, height FROM files WHERE message_id = ? ORDER BY created_at, rowid').all(messageId) as Row[])
      .map((r) => ({ id: r.id, name: r.name, mime: r.mime, size: Number(r.size), width: r.width ?? null, height: r.height ?? null }));
  }

  fileNameTaken(root: string, name: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM files WHERE root = ? AND name = ? COLLATE NOCASE').get(root, name);
  }

  // ---- reviews of changes (changes.ts) --------------------------------------------------------
  insertReview(r: StoredReview & { files: StoredChange[] }): void {
    const bytes = r.files.reduce((n, f) => n + Buffer.byteLength(f.before ?? '') + Buffer.byteLength(f.after ?? ''), 0);
    this.tx(() => {
      this.db.prepare('INSERT INTO reviews (message_id, conversation_id, folder, branch, partial, remote, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(r.messageId, r.conversationId, r.folder, r.branch, r.partial ? 1 : 0, r.remote ? 1 : 0, bytes, r.createdAt);
      const add = this.db.prepare(`INSERT INTO review_files (message_id, path, status, member, additions, deletions, is_binary, restored, text_before, text_after, mode, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const f of r.files) {
        add.run(r.messageId, f.path, f.status, f.member, f.additions, f.deletions, f.binary ? 1 : 0, f.restored ? 1 : 0, f.before, f.after, f.mode, f.state);
      }
    });
  }

  private toFileSummary(r: Row): FileSummary {
    return {
      path: r.path, status: r.status, member: r.member ?? null, additions: r.additions ?? null, deletions: r.deletions ?? null,
      binary: !!r.is_binary, restored: !!r.restored,
    };
  }

  listReviews(conversationId: string): (StoredReview & { files: FileSummary[] })[] {
    const files = this.db.prepare('SELECT path, status, member, additions, deletions, is_binary, restored FROM review_files WHERE message_id = ? ORDER BY path');
    return (this.db.prepare('SELECT * FROM reviews WHERE conversation_id = ? ORDER BY created_at, rowid').all(conversationId) as Row[]).map((r) => ({
      messageId: r.message_id, conversationId: r.conversation_id, folder: r.folder, branch: r.branch ?? null, partial: !!r.partial,
      remote: !!r.remote, createdAt: Number(r.created_at), files: (files.all(r.message_id) as Row[]).map((f) => this.toFileSummary(f)),
    }));
  }

  getChange(conversationId: string, messageId: string, path: string): { file: StoredChange; folder: string } | null {
    const r = this.db.prepare(`SELECT f.*, r.folder FROM review_files f JOIN reviews r ON r.message_id = f.message_id
      WHERE r.conversation_id = ? AND r.message_id = ? AND f.path = ?`).get(conversationId, messageId, path) as Row | undefined;
    if (!r) return null;
    return {
      folder: r.folder,
      file: { ...this.toFileSummary(r), before: r.text_before ?? null, after: r.text_after ?? null, mode: r.mode ?? null, state: r.state ?? null },
    };
  }

  setChangeRestored(messageId: string, path: string): void {
    this.db.prepare('UPDATE review_files SET restored = 1 WHERE message_id = ? AND path = ?').run(messageId, path);
  }

  // Changes older answers made to the same file of the same folder that left exactly this text behind, not undone yet.
  earlierChanges(messageId: string, folder: string, path: string, text: string): { messageId: string; state: string }[] {
    return (this.db.prepare(`SELECT f.message_id, f.state FROM review_files f JOIN reviews r ON r.message_id = f.message_id
      JOIN reviews mine ON mine.message_id = ?
      WHERE r.folder = ? AND r.rowid < mine.rowid AND f.path = ? AND f.restored = 0 AND f.state IS NOT NULL AND f.text_after = ?`)
      .all(messageId, folder, path, text) as Row[]).map((r) => ({ messageId: r.message_id, state: r.state }));
  }

  setChangeState(messageId: string, path: string, state: string): void {
    this.db.prepare('UPDATE review_files SET state = ? WHERE message_id = ? AND path = ?').run(state, messageId, path);
  }

  // Keeps the newest: by age, per conversation, in all, and by the text stored.
  pruneReviews(o: { before: number; perConversation: number; total: number; bytes: number }): void {
    this.tx(() => {
      const drop = this.db.prepare('DELETE FROM reviews WHERE message_id = ?');
      const seen = new Map<string, number>();
      let total = 0;
      let bytes = 0;
      const rows = this.db.prepare('SELECT message_id, conversation_id, bytes, created_at FROM reviews ORDER BY created_at DESC, rowid DESC').all() as Row[];
      for (const r of rows) {
        const n = (seen.get(r.conversation_id) ?? 0) + 1;
        if (Number(r.created_at) < o.before || n > o.perConversation || total + 1 > o.total || bytes + Number(r.bytes) > o.bytes) {
          drop.run(r.message_id);
          continue;
        }
        seen.set(r.conversation_id, n);
        total++;
        bytes += Number(r.bytes);
      }
    });
  }

  // ---- trash --------------------------------------------------------------------------------
  insertTrash(t: StoredTrash): void {
    this.db.prepare('INSERT INTO trash (id, name, from_path, kind, size, deleted_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(t.id, t.name, t.from, t.kind, t.size, t.deletedAt);
  }

  listTrash(): StoredTrash[] {
    return (this.db.prepare('SELECT * FROM trash ORDER BY deleted_at DESC, rowid DESC').all() as Row[])
      .map((r) => ({ id: r.id, name: r.name, from: r.from_path, kind: r.kind, size: Number(r.size), deletedAt: Number(r.deleted_at) }));
  }

  getTrash(id: string): StoredTrash | null {
    return this.listTrash().find((t) => t.id === id) ?? null;
  }

  // Gone for good, or restored (then a project's memory has moved back already).
  deleteTrash(id: string): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM trash WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM project_memory WHERE owner = ?').run(`trash/${id}`);
    });
  }

  // ---- native sessions ----------------------------------------------------------------------
  getSession(conversationId: string, provider: ProviderId): NativeSession {
    const r = this.db.prepare('SELECT session_id, last_rev FROM native_sessions WHERE conversation_id = ? AND provider = ?')
      .get(conversationId, provider) as Row | undefined;
    return r ? { sessionId: r.session_id ?? null, lastRev: Number(r.last_rev) } : { sessionId: null, lastRev: 0 };
  }

  setSession(conversationId: string, provider: ProviderId, s: Partial<NativeSession>): void {
    const cur = this.getSession(conversationId, provider);
    const next = {
      sessionId: s.sessionId !== undefined ? s.sessionId : cur.sessionId,
      lastRev: s.lastRev !== undefined ? s.lastRev : cur.lastRev,
    };
    this.db.prepare(`INSERT INTO native_sessions (conversation_id, provider, session_id, last_rev) VALUES (?, ?, ?, ?)
      ON CONFLICT (conversation_id, provider) DO UPDATE SET session_id = excluded.session_id, last_rev = excluded.last_rev`)
      .run(conversationId, provider, next.sessionId, next.lastRev);
  }

  serversSeen(conversationId: string, provider: ProviderId): string | null {
    const r = this.db.prepare('SELECT servers_seen FROM native_sessions WHERE conversation_id = ? AND provider = ?')
      .get(conversationId, provider) as Row | undefined;
    return r?.servers_seen ?? null;
  }

  setServersSeen(conversationId: string, provider: ProviderId, seen: string): void {
    this.setSession(conversationId, provider, {});
    this.db.prepare('UPDATE native_sessions SET servers_seen = ? WHERE conversation_id = ? AND provider = ?').run(seen, conversationId, provider);
  }

  // ---- skills -------------------------------------------------------------------------------
  listSkills(): { name: string; enabled: boolean; source: string | null; updatedAt: number; reviewedVersion: string | null }[] {
    return (this.db.prepare('SELECT * FROM skills ORDER BY name').all() as Row[])
      .map((r) => ({ name: r.name, enabled: !!r.enabled, source: r.source ?? null, updatedAt: Number(r.updated_at), reviewedVersion: r.reviewed_version ?? null }));
  }

  getSkill(name: string): { name: string; enabled: boolean; source: string | null; updatedAt: number; reviewedVersion: string | null } | null {
    return this.listSkills().find((s) => s.name === name) ?? null;
  }

  putSkill(s: { name: string; enabled: boolean; source: string | null; updatedAt: number; reviewedVersion?: string | null }): void {
    this.db.prepare(`INSERT INTO skills (name, enabled, source, updated_at, reviewed_version) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET enabled = excluded.enabled, source = excluded.source, updated_at = excluded.updated_at, reviewed_version = excluded.reviewed_version`)
      .run(s.name, s.enabled ? 1 : 0, s.source, s.updatedAt, s.reviewedVersion ?? null);
  }

  deleteSkill(name: string): void {
    this.db.prepare('DELETE FROM skills WHERE name = ?').run(name);
  }

  // ---- servers ------------------------------------------------------------------------------
  private toServer(r: Row): StoredServer {
    return {
      name: r.name, host: r.host, port: Number(r.port), user: r.user, jump: r.jump ?? null, note: r.note,
      publicKey: r.public_key, fingerprint: r.fingerprint ?? null, hostKeys: JSON.parse(r.host_keys),
      scanned: r.scanned ? JSON.parse(r.scanned) : null, state: r.state, detail: r.detail ?? null,
      address: r.address ?? null, opened: r.opened ?? null, opening: r.opening ?? null, createdAt: Number(r.created_at),
    };
  }

  listServers(): StoredServer[] {
    return (this.db.prepare('SELECT * FROM servers ORDER BY name').all() as Row[]).map((r) => this.toServer(r));
  }

  getServer(name: string): StoredServer | null {
    const r = this.db.prepare('SELECT * FROM servers WHERE name = ?').get(name) as Row | undefined;
    return r ? this.toServer(r) : null;
  }

  putServer(s: StoredServer): void {
    this.db.prepare(`INSERT INTO servers (name, host, port, user, jump, note, public_key, fingerprint, host_keys, scanned, state, detail, address, opened, created_at, opening)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET host = excluded.host, port = excluded.port, user = excluded.user, jump = excluded.jump,
        note = excluded.note, public_key = excluded.public_key, fingerprint = excluded.fingerprint, host_keys = excluded.host_keys,
        scanned = excluded.scanned, state = excluded.state, detail = excluded.detail, address = excluded.address, opened = excluded.opened,
        opening = excluded.opening`)
      .run(s.name, s.host, s.port, s.user, s.jump, s.note, s.publicKey, s.fingerprint, JSON.stringify(s.hostKeys),
        s.scanned ? JSON.stringify(s.scanned) : null, s.state, s.detail, s.address, s.opened, s.createdAt, s.opening ?? null);
  }

  pendingCloses(): string[] {
    return (this.db.prepare('SELECT ip_port FROM pending_closes ORDER BY since').all() as Row[]).map((r) => r.ip_port);
  }

  addPendingClose(ipPort: string, since: number): void {
    this.db.prepare('INSERT INTO pending_closes (ip_port, since) VALUES (?, ?) ON CONFLICT (ip_port) DO NOTHING').run(ipPort, since);
  }

  donePendingClose(ipPort: string): void {
    this.db.prepare('DELETE FROM pending_closes WHERE ip_port = ?').run(ipPort);
  }

  deleteServer(name: string): void {
    this.db.prepare('DELETE FROM servers WHERE name = ?').run(name);
    for (const r of this.db.prepare("SELECT id, servers FROM conversations WHERE servers LIKE ? ESCAPE '\\'").all(`%"${name}"%`) as Row[]) {
      const list = (JSON.parse(r.servers) as string[]).filter((n) => n !== name);
      this.db.prepare('UPDATE conversations SET servers = ? WHERE id = ?').run(JSON.stringify(list), r.id);
    }
  }

  // ---- MCP ----------------------------------------------------------------------------------
  private toMcp(r: Row): McpEntry {
    return {
      server: JSON.parse(r.config) as McpServer, enabled: !!r.enabled, kind: r.kind ?? 'command',
      state: r.state ?? 'unchecked', detail: r.detail ?? null, tools: JSON.parse(r.tools ?? '[]'),
      conn: r.conn ?? '', rev: Number(r.rev ?? 1),
    };
  }

  listMcp(): McpEntry[] {
    return (this.db.prepare('SELECT * FROM mcp ORDER BY name').all() as Row[]).map((r) => this.toMcp(r));
  }

  getMcp(name: string): McpEntry | null {
    const r = this.db.prepare('SELECT * FROM mcp WHERE name = ?').get(name) as Row | undefined;
    return r ? this.toMcp(r) : null;
  }

  // A new or changed server starts unchecked.
  // A new entry gets a new connection id; a change keeps it and raises the revision, and makes it unchecked.
  putMcp(server: McpServer, enabled: boolean, kind: McpEntry['kind'] = server.url ? 'url' : 'command'): void {
    this.db.prepare(`INSERT INTO mcp (name, config, enabled, kind, state, detail, tools, conn, rev) VALUES (?, ?, ?, ?, 'unchecked', NULL, '[]', lower(hex(randomblob(16))), 1)
      ON CONFLICT (name) DO UPDATE SET config = excluded.config, enabled = excluded.enabled, kind = excluded.kind,
        state = 'unchecked', detail = NULL, tools = '[]', rev = mcp.rev + 1`)
      .run(server.name, JSON.stringify(server), enabled ? 1 : 0, kind);
  }

  // Only for the connection and revision a result belongs to: a stale one changes nothing.
  setMcpCheckIf(name: string, conn: string, rev: number, state: McpEntry['state'], detail: string | null, tools?: McpEntry['tools']): boolean {
    const r = tools
      ? this.db.prepare('UPDATE mcp SET state = ?, detail = ?, tools = ? WHERE name = ? AND conn = ? AND rev = ?').run(state, detail, JSON.stringify(tools), name, conn, rev)
      : this.db.prepare('UPDATE mcp SET state = ?, detail = ? WHERE name = ? AND conn = ? AND rev = ?').run(state, detail, name, conn, rev);
    return Number(r.changes) > 0;
  }

  setMcpCheck(name: string, state: McpEntry['state'], detail: string | null, tools?: McpEntry['tools']): void {
    if (tools) this.db.prepare('UPDATE mcp SET state = ?, detail = ?, tools = ? WHERE name = ?').run(state, detail, JSON.stringify(tools), name);
    else this.db.prepare('UPDATE mcp SET state = ?, detail = ? WHERE name = ?').run(state, detail, name);
  }

  setMcpConfig(name: string, server: McpServer): void {
    this.db.prepare('UPDATE mcp SET config = ? WHERE name = ?').run(JSON.stringify(server), name);
  }

  setMcpEnabled(name: string, enabled: boolean): void {
    this.db.prepare('UPDATE mcp SET enabled = ? WHERE name = ?').run(enabled ? 1 : 0, name);
  }

  deleteMcp(name: string): boolean {
    return Number(this.db.prepare('DELETE FROM mcp WHERE name = ?').run(name).changes) > 0;
  }

  // ---- recovery -----------------------------------------------------------------------------
  unfinishedMessages(): StoredMessage[] {
    return (this.db.prepare("SELECT * FROM messages WHERE status IN ('running', 'queued') ORDER BY n").all() as Row[])
      .map((r) => this.toMessage(r));
  }

  // ---- team mode: tasks ---------------------------------------------------------------------
  private toTask(r: Row): StoredTask {
    return {
      id: r.id, conversationId: r.conversation_id, group: r.group_id, title: r.title, task: r.task, member: r.member,
      after: JSON.parse(r.after_ids) as string[], state: r.state, reason: r.reason ?? null, resetsAt: r.resets_at ?? null,
      review: r.review ? JSON.parse(r.review) : null, messageIds: JSON.parse(r.message_ids) as string[],
      createdAt: Number(r.created_at), finishedAt: r.finished_at ?? null,
      writes: !!r.writes, stage: r.stage, started: !!r.started, told: !!r.told, resultId: r.result_id ?? null, findingsId: r.findings_id ?? null,
    };
  }

  putTask(t: StoredTask): void {
    this.db.prepare(`INSERT INTO team_tasks (id, conversation_id, group_id, title, task, member, after_ids, state, reason, resets_at, review, message_ids,
        created_at, finished_at, writes, stage, started, told, result_id, findings_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET member = excluded.member, after_ids = excluded.after_ids, state = excluded.state, reason = excluded.reason,
        resets_at = excluded.resets_at, review = excluded.review, message_ids = excluded.message_ids, finished_at = excluded.finished_at,
        writes = excluded.writes, stage = excluded.stage, started = excluded.started, told = excluded.told,
        result_id = excluded.result_id, findings_id = excluded.findings_id`)
      .run(t.id, t.conversationId, t.group, t.title, t.task, t.member, JSON.stringify(t.after), t.state, t.reason, t.resetsAt,
        t.review ? JSON.stringify(t.review) : null, JSON.stringify(t.messageIds), t.createdAt, t.finishedAt,
        t.writes ? 1 : 0, t.stage, t.started ? 1 : 0, t.told ? 1 : 0, t.resultId, t.findingsId);
  }

  // In the order they were given; group: only that answer's.
  listTasks(conversationId: string, group?: string): StoredTask[] {
    const rows = group === undefined
      ? this.db.prepare('SELECT * FROM team_tasks WHERE conversation_id = ? ORDER BY n').all(conversationId)
      : this.db.prepare('SELECT * FROM team_tasks WHERE conversation_id = ? AND group_id = ? ORDER BY n').all(conversationId, group);
    return (rows as Row[]).map((r) => this.toTask(r));
  }

  unfinishedTasks(): StoredTask[] {
    return (this.db.prepare("SELECT * FROM team_tasks WHERE state IN ('waiting', 'queued', 'running', 'reviewing') ORDER BY n").all() as Row[]).map((r) => this.toTask(r));
  }

  // What each conversation's pages were last told about resuming, as JSON.
  lastResumes(): Map<string, string> {
    const rows = this.db.prepare("SELECT conversation_id, data FROM events WHERE seq IN (SELECT MAX(seq) FROM events WHERE event = 'resume' GROUP BY conversation_id)").all() as Row[];
    return new Map(rows.map((r) => [r.conversation_id, JSON.stringify(JSON.parse(r.data).resume)]));
  }

  // The newest group with tasks and the lead that answered, when the person has written nothing since.
  newestTeamGroup(conversationId: string): { group: string; lead: string | null } | null {
    const t = this.db.prepare('SELECT group_id FROM team_tasks WHERE conversation_id = ? ORDER BY n DESC LIMIT 1').get(conversationId) as Row | undefined;
    if (!t) return null;
    const m = this.db.prepare("SELECT n, member FROM messages WHERE conversation_id = ? AND group_id = ? AND part = 'answer' ORDER BY n DESC LIMIT 1")
      .get(conversationId, t.group_id) as Row | undefined;
    if (!m) return null;
    const later = this.db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? AND author = 'user' AND into_id IS NULL AND n > ? LIMIT 1").get(conversationId, m.n);
    return later ? null : { group: t.group_id, lead: m.member ?? null };
  }

  // ---- messages written while an answer runs ---------------------------------------------------
  private toWaiting(r: Row): StoredWaiting {
    return {
      id: r.id, conversationId: r.conversation_id, text: r.text, files: JSON.parse(r.files) as string[], image: r.image ?? null,
      state: r.state, note: r.note ?? null, createdAt: Number(r.created_at),
    };
  }

  // In the order they were written.
  listWaiting(conversationId: string): StoredWaiting[] {
    return (this.db.prepare('SELECT * FROM waiting WHERE conversation_id = ? ORDER BY n').all(conversationId) as Row[]).map((r) => this.toWaiting(r));
  }

  getWaiting(conversationId: string, id: string): StoredWaiting | null {
    const r = this.db.prepare('SELECT * FROM waiting WHERE conversation_id = ? AND id = ?').get(conversationId, id) as Row | undefined;
    return r ? this.toWaiting(r) : null;
  }

  // Those that were not held when the runner ended.
  openWaiting(): StoredWaiting[] {
    return (this.db.prepare("SELECT * FROM waiting WHERE state <> 'held' ORDER BY n").all() as Row[]).map((r) => this.toWaiting(r));
  }

  addWaiting(w: StoredWaiting): void {
    this.db.prepare('INSERT INTO waiting (id, conversation_id, text, files, image, state, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(w.id, w.conversationId, w.text, JSON.stringify(w.files), w.image, w.state, w.note, w.createdAt);
  }

  setWaiting(id: string, state: StoredWaiting['state'], note: string | null = null): void {
    this.db.prepare('UPDATE waiting SET state = ?, note = ? WHERE id = ?').run(state, note, id);
  }

  dropWaiting(id: string): void {
    this.db.prepare('DELETE FROM waiting WHERE id = ?').run(id);
  }

  // ---- team mode: roles and saved teams -----------------------------------------------------
  // Built-in roles live in the code (team.ts); a row with builtin = 1 only keeps a brief the person changed.
  roleRows(): { id: string; title: string; brief: string; writes: boolean; builtin: boolean; createdAt: number }[] {
    return (this.db.prepare('SELECT * FROM roles ORDER BY created_at, rowid').all() as Row[]).map((r) => ({
      id: r.id, title: r.title, brief: r.brief, writes: !!r.writes, builtin: !!r.builtin, createdAt: Number(r.created_at),
    }));
  }

  putRole(r: Role, createdAt: number): void {
    this.db.prepare(`INSERT INTO roles (id, title, brief, writes, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, brief = excluded.brief, writes = excluded.writes`)
      .run(r.id, r.title, r.brief, r.writes ? 1 : 0, r.builtin ? 1 : 0, createdAt);
  }

  deleteRole(id: string): void {
    this.db.prepare('DELETE FROM roles WHERE id = ?').run(id);
  }

  listTeams(): Team[] {
    return (this.db.prepare('SELECT * FROM teams ORDER BY created_at, rowid').all() as Row[])
      .map((r) => ({ id: r.id, name: r.name, members: JSON.parse(r.members) as Member[] }));
  }

  getTeam(id: string): Team | null {
    const r = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(id) as Row | undefined;
    return r ? { id: r.id, name: r.name, members: JSON.parse(r.members) as Member[] } : null;
  }

  putTeam(t: Team, now: number): void {
    this.db.prepare(`INSERT INTO teams (id, name, members, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, members = excluded.members, updated_at = excluded.updated_at`)
      .run(t.id, t.name, JSON.stringify(t.members), now, now);
  }

  deleteTeam(id: string): void {
    this.db.prepare('DELETE FROM teams WHERE id = ?').run(id);
  }

  // Open (not archived) conversations whose members use a role.
  conversationsUsingRole(role: string): number {
    let n = 0;
    for (const r of this.db.prepare("SELECT members FROM conversations WHERE archived = 0 AND members != '[]'").all() as Row[]) {
      if ((JSON.parse(r.members) as Member[]).some((m) => m.role === role)) n++;
    }
    return n;
  }
}
