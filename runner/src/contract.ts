// The shared contract. Every part of the runner and the browser code is written against this file.
// Change it only with the orchestrator's agreement.

// All times are unix milliseconds, except resetsAt, which is unix seconds because the vendors send it so.

export type ProviderId = 'claude' | 'chatgpt' | 'gemini';
export type Mode = 'solo' | 'round' | 'compare' | 'lead';
// compare: every participant answers the same message on its own, from the same snapshot and without seeing the others (read-only,
//          at the same time); then participants[0] gets all answers and writes the merged one. Fewer than two participants: 400.
// lead:    participants[0] does the work and may ask the others through the tool "ask_colleague"; they answer read-only, with no
//          approvals (anything that would ask is refused), and their answer goes back to the lead and into the transcript.

export interface ModelInfo {
  id: string; label: string; efforts: string[]; defaultEffort: string | null;
  resolves: string | null;          // for entries that follow the newest: label of the model they mean right now; null for a fixed model
  isNew: boolean;                   // first seen within the last 14 days (never on the very first listing)
}
// Model lists always come from the vendors' own programs, never from our code. Every provider's first entry has id "auto":
// "the vendor's recommended model". Claude also has "opus", "sonnet", "haiku", "fable": the newest of that family.
export interface LimitWindow { label: string; usedPercent: number; resetsAt: number | null } // unix seconds
// ---- Signing an AI in, from the page --------------------------------------------------------
// The runner runs the vendor program's own sign-in in a terminal of its own (same box and network as turns) and
// relays it. Nothing the owner types and nothing the program prints after the link is stored, logged or sent as
// an event; the link and the device code live in memory only while the sign-in runs.
//   POST   /signin/:provider        -> 201 SignIn    one at a time per AI; 409 while a turn of that AI runs
//   GET    /signin/:id              -> SignIn
//   POST   /signin/:id/input {text} -> SignIn        what the program asks for (a code, or a choice)
//   DELETE /signin/:id              -> 204           stops it
//   POST   /signout/:provider       -> ProviderStatus  the program's own sign-out
// A sign-in ends by itself after 15 minutes. After 'done' the AI's status and limits are read again.
export type SignInState = 'starting' | 'open_link' | 'needs_code' | 'working' | 'done' | 'failed';
export interface SignIn {
  id: string; provider: ProviderId; state: SignInState;
  url: string | null;               // the link the program printed, to open in the owner's own browser
  userCode: string | null;          // a device code the program printed for the owner to type at the vendor
  prompt: string | null;            // the program's own question, cleaned of terminal codes
  detail: string | null;            // a plain sentence of ours (never program output)
  startedAt: number;
}

export interface ProviderStatus {
  id: ProviderId; label: string; signedIn: boolean; detail: string | null;
  models: ModelInfo[]; defaultModel: string | null;
  limits: LimitWindow[];            // exactly what the vendor reports; [] when it reports nothing
  limitsAt: number | null;          // when those limits were read (ms); null when never. Filled in by the engine
}

export interface McpServer { name: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }

export interface McpInfo {
  name: string; enabled: boolean; kind: 'command' | 'url' | 'builtin'; target: string;   // the command line or the url, never secrets
  title?: string;  // built-ins: the name people see ("Blender")
  envNames: string[]; headerNames: string[];
  state: 'unchecked' | 'ready' | 'needs_login' | 'failed'; detail: string | null; tools: { name: string; description: string }[];
}
export interface RegistryEntry { name: string; title: string; description: string; version: string; source: string | null; needs: string[]; server: McpServer }

// A skill is a folder with a SKILL.md (front matter: name, description), shared by all three AIs.
export interface Skill {
  name: string; description: string; enabled: boolean; source: string | null;   // where it came from: a link, "upload" or "written here"
  version: string;                  // hash of every file in it
  reviewed: boolean;                // the owner has seen this version; an imported one cannot be enabled before
  files: number; size: number; hasScripts: boolean; updatedAt: number; problem: string | null;  // why it cannot be used, in plain words
}

// ---- One AI turn ---------------------------------------------------------------------------
export interface TurnRequest {
  turnId: string;
  cwd: string;                      // the project's folder, or the conversation's own when it has no project
  writable: boolean;                // false: the sandbox mounts cwd read-only
  model: string; effort: string | null;
  nativeSessionId: string | null;   // null: start a new native session
  instructions: string;             // standing text (who is in the room, house rules); given when a session starts
  prompt: string;                   // only what this AI has not seen yet
  attachments: string[];            // absolute paths inside cwd
  mcp: McpServer[];
  bypass: boolean;                  // true: never ask, allow everything the sandbox can do. The sandbox itself never changes
  colleagues: ProviderId[];         // lead mode, for the lead's turn only: whom it may ask; [] otherwise
  skillsDir: string | null;         // folder with the enabled skills, mounted read-only where each CLI looks for them
  servers: ServerAccess[];          // servers connected to this conversation; always [] when writable is false
}
// What a turn needs to reach a server. The private key never enters the sandbox: an ssh-agent made for the turn holds it.
export interface ServerAccess { name: string; host: string; port: number; user: string; jump: string | null; note: string; keyFile: string; hostKeys: string[] }

export type ToolKind = 'command' | 'edit' | 'read' | 'search' | 'web' | 'mcp' | 'image' | 'other';
export type TurnEvent =
  | { type: 'ask'; id: string; to: ProviderId; question: string }                    // lead mode: waits until answer() is called
  | { type: 'session'; nativeSessionId: string }                                  // as soon as it is known
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }                                           // summaries only, when the vendor sends them
  | { type: 'tool'; id: string; kind: ToolKind; title: string; status: 'running' | 'done' | 'failed' | 'refused'; output?: string }
  | { type: 'approval'; id: string; kind: ToolKind; title: string; detail: string } // waits until respond() is called
  | { type: 'image'; path: string }                                               // absolute path of a finished image
  | { type: 'limits'; limits: LimitWindow[] }
  | { type: 'usage'; inputTokens: number; outputTokens: number; contextUsed: number | null; contextSize: number | null }
  | { type: 'model'; model: string; note: string | null };                       // the exact model that answers; note set when a retired model was replaced

export type TurnEnd =
  | { status: 'completed' }
  | { status: 'stopped' }                                                         // stop() was called
  | { status: 'limit'; message: string; resetsAt: number | null }
  | { status: 'signed_out'; message: string }
  | { status: 'session_lost'; message: string }                                   // native session gone: the engine rebuilds it
  | { status: 'failed'; message: string };

export interface TurnHandle {
  respond(approvalId: string, allow: boolean): void;
  answer(askId: string, text: string, failed?: boolean): void;   // the colleague's answer to an 'ask' event, or why there is none
  stop(): void;
  setBypass(on: boolean): void;     // counts from the next question; the engine calls it BEFORE it publishes the change
  done: Promise<TurnEnd>;           // never rejects; settles only after the process has exited
}
export interface Adapter {
  id: ProviderId;
  status(): Promise<ProviderStatus>;                                              // never throws; signedIn false on trouble (limitsAt is the engine's)
  limits?(): Promise<LimitWindow[]>;                                              // optional, light: only the plan's limits; may throw
  run(req: TurnRequest, emit: (e: TurnEvent) => void): TurnHandle;
}

// ---- What the browser sees (JSON over the runner's HTTP API) ---------------------------------
export interface Participant { provider: ProviderId; model: string; effort: string | null }
export interface Conversation {
  id: string; title: string; mode: Mode; rounds: number; participants: Participant[]; // participants[0] answers in solo
  archived: boolean; createdAt: number; updatedAt: number; busy: boolean;
  project: string | null;           // name of a folder in projects/; null: the conversation has its own folder
  bypass: boolean;                  // off for every new conversation
  servers: string[];                // names of connected servers; [] for every new conversation
  via: string[];                    // jump servers those go through: the AI can sign in to them as well, so they are always shown
}
export interface Server {
  name: string;                     // [a-z0-9-]{1,32}; the AI connects with "ssh <name>"
  host: string; port: number; user: string;
  jump: string | null;              // name of another server to go through
  note: string;                     // what the AI should know about it, in the owner's words
  publicKey: string;                // the owner puts this line in authorized_keys on that server
  fingerprint: string | null;       // the pinned host key, or the one waiting for the first confirmation
  offered: string | null;           // a different host key the server shows now; null when it matches. Set means state failed
  state: 'new' | 'unconfirmed' | 'ready' | 'failed'; detail: string | null;
}
export interface Project { name: string; updatedAt: number; conversations: number }
// Files. A path is relative, with "/" between parts and no leading slash: "projects/<name>/…" or "conversations/<id>/…".
export interface FsEntry {
  name: string; path: string; label: string | null;   // label: the conversation's title, for folders in conversations/
  kind: 'folder' | 'file' | 'link'; size: number; modifiedAt: number; mime: string | null;
}
export interface TrashEntry { id: string; name: string; from: string; kind: 'folder' | 'file' | 'link'; size: number; deletedAt: number }
// What is going on in a conversation right now. waiting: an AI needs an approval (it wins over working).
export interface Activity { id: string; title: string; state: 'working' | 'waiting'; providers: ProviderId[]; since: number }
export interface FileRef {
  id: string; name: string; mime: string; size: number;
  width: number | null; height: number | null;   // raster images: from the file's own header when it was stored; else null
}
export interface ToolRun { id: string; kind: ToolKind; title: string; status: 'running' | 'done' | 'failed' | 'refused'; output: string }
export interface Message {
  id: string; conversationId: string; author: 'user' | ProviderId; model: string | null;
  part: 'answer' | 'separate' | 'merged' | 'advice';   // separate: one of compare's own answers; merged: compare's result; advice: a colleague's answer in lead mode
  group: string | null;              // messages of one compare round, or an advice with the lead's message it belongs to, share it
  askedBy: ProviderId | null; question: string | null;   // advice only: who asked, and what
  text: string; thinking: string; tools: ToolRun[]; files: FileRef[];
  status: 'queued' | 'running' | 'done' | 'stopped' | 'limit' | 'signed_out' | 'failed' | 'interrupted';
  note: string | null;              // why it ended, in plain words, when status is not done
  createdAt: number; finishedAt: number | null;
}
export interface Approval {
  id: string; conversationId: string; messageId: string; provider: ProviderId; kind: ToolKind; title: string; detail: string;
  // title is a short summary; detail is EVERYTHING that will happen, word for word (the whole command, all arguments). What is
  // too long to show (over 64 KB) is refused by the adapter, never cut.
  state: 'pending' | 'allowed' | 'refused' | 'expired'; createdAt: number;
}
// GET /conversations/:id. Load this, then open the stream with ?after=<cursor>.
export interface Snapshot { conversation: Conversation; messages: Message[]; approvals: Approval[]; cursor: number }

// Stream: SSE, "id: <seq>", "event: <name>", "data: <json>", plus ": keepalive" every 15 s.
export type StreamEvent =
  | { event: 'message'; data: Message }                                           // created, or final state: replaces the whole message
  | { event: 'text'; data: { messageId: string; delta: string } }
  | { event: 'thinking'; data: { messageId: string; delta: string } }
  | { event: 'tool'; data: { messageId: string; tool: ToolRun } }                 // replaces the tool with the same id
  | { event: 'file'; data: { messageId: string; file: FileRef } }
  | { event: 'approval'; data: Approval }                                         // pending, then its final state
  | { event: 'conversation'; data: Conversation }
  | { event: 'limits'; data: { provider: ProviderId; limits: LimitWindow[] } };

/* HTTP API, on a unix socket per category. JSON in and out; errors are {error:{code,message}} with a 4xx/5xx status.
   GET    /state                       {category, providers: ProviderStatus[], mcp: {name,enabled}[]}
   GET    /activity                    {conversations: Activity[]}: every conversation where something is going on right now. Cheap; asked every few seconds
   POST   /state/refresh               asks every CLI again, returns the same as GET /state
   GET    /mcp                         {servers: McpInfo[]};   GET /mcp/registry?q= {servers: RegistryEntry[]} from the public MCP registry; no q: its latest servers (cached; [] when unreachable)
   PUT    /mcp/:name                   {enabled:boolean} | a McpServer to add -> McpInfo;   DELETE /mcp/:name
   POST   /mcp/import                  {text}: the usual {"mcpServers": {...}} JSON -> {servers: McpInfo[]}
   POST   /mcp/:name/check             starts it in the sandbox (or calls the url) and lists its tools -> McpInfo
   POST   /mcp/:name/login             {returnUrl} -> {url}: OAuth, done once by the runner and used for all three AIs
   POST   /mcp/login/finish            {state, code, iss?} -> McpInfo; pass iss on when the service sends it
   GET    /conversations?q=&archived=0 {conversations: Conversation[]} newest first; q searches titles and message text
   POST   /conversations               {title?, mode?, participants?, project?, bypass?, servers?}  -> Conversation
   GET    /conversations/:id           Snapshot
   PATCH  /conversations/:id           {title?, mode?, rounds?, participants?, archived?, project?, bypass?, servers?} -> Conversation; servers count from the next turn; project only while it has no messages, bypass also while busy (counts from the next approval).
                                      servers: 409 busy while a turn runs (stop it first). Bypass together with servers needs confirm: {bypass: true, servers: string[]}
                                      naming exactly servers + via as they really are, the running turn's included; else 428 {servers: string[]}. The runner checks this itself
   DELETE /conversations/:id           204; refused with 409 while busy
   POST   /conversations/:id/messages  {text, files?: string[], image?: 'chatgpt'|'gemini'} -> 202 {message}; 409 while busy
   POST   /conversations/:id/stop      202
   POST   /conversations/:id/files     raw body, headers Content-Type and X-Filename (URI-encoded) -> FileRef; max 50 MB
   GET    /files/:id                   the file
   POST   /approvals/:id               {allow:boolean} -> Approval; 409 unless pending
   GET    /conversations/:id/events    the stream; ?after=<seq> or Last-Event-ID. The runner ends each stream after 60 s; the browser comes back with its cursor, and is checked again

   Skills (per category)
   GET    /skills                      {skills: Skill[]};   GET /skills/:name {skill, text, manifest: {path,size,script}[]}: its SKILL.md and every file
   GET    /skills/:name/file?path=     {text|null, size}: one file of it, text up to 256 KB
   PUT    /skills/:name                {enabled:boolean, version?: the version that was looked at; needed for an imported one, else 428} | {text} to write or change its SKILL.md -> Skill;   DELETE /skills/:name
   POST   /skills/import               a zip as raw body, or JSON {url} of a public GitHub repository or folder -> {skills: Skill[]}, switched off until enabled.
                                      409 {conflicts: string[]} when a name exists, and nothing is changed; {replace: string[]} (query for a zip) names what may be replaced; the old one goes to the trash
   In a message "/skill-name" at the start calls a skill for the AI that answers.

   Servers (per category)
   GET    /servers                     {servers: Server[]}
   POST   /servers                     {name, host, port?, user, jump?, note?} -> Server; makes a new ed25519 key for it
   PATCH  /servers/:name               {host?, port?, user?, jump?, note?} -> Server; a new address must be confirmed again
   POST   /servers/:name/check         {fingerprint?} -> Server; reads the host key, and signs in once the fingerprint is confirmed.
                                      A changed host key gives failed; sending the NEW fingerprint back is the owner's explicit yes and pins it
   DELETE /servers/:name               204; removes the key here and disconnects it from every conversation

   Projects and files (every path is checked after resolving links; outside projects/ and conversations/ is 403)
   GET    /projects                    {projects: Project[]};   POST /projects {name} -> Project
   PATCH  /projects/:name              {name} -> Project; its conversations follow;   DELETE /projects/:name  204: to the trash; 409 busy
   GET    /fs?path=                    {path, entries: FsEntry[]}; "" lists projects and conversations
   GET    /fs/file?path=&download=0    the file, with Range; safe types inline, everything else as a download
   GET    /fs/text?path=               {text, version, truncated}; UTF-8 text up to 2 MB
   PUT    /fs/text?path=               {text, version} -> {version}; 409 when the file changed since it was read
   POST   /fs/upload?path=<folder>     raw body, X-Filename (may contain "/" for a folder upload) -> FsEntry; max 2 GB; never overwrites: "name (2)"
   POST   /fs/upload/start             {path: <folder>, name, size} -> {id}; for files over 90 MB, because Cloudflare stops one request at 100 MB
   PUT    /fs/upload/:id?offset=       raw bytes, at most 90 MB; must continue exactly where the last piece ended, else 409 {offset}
   POST   /fs/upload/:id/finish        -> FsEntry; same naming rule as above;   DELETE /fs/upload/:id gives up; unfinished ones go after 24 h
   POST   /fs/folder                   {path} -> FsEntry
   POST   /fs/move                     {paths: string[], to: <folder>} | {path, name} to rename;   POST /fs/copy {paths, to}
   POST   /fs/trash                    {paths};   GET /fs/trash {entries: TrashEntry[]};   POST /fs/restore {ids};   DELETE /fs/trash empties it
   GET    /fs/zip?path=                a folder as a zip
   GET    /fs/search?q=&path=          {entries: FsEntry[], truncated}; by name
   Changes are refused with 409 busy while an AI is writing in that project or conversation.
*/
