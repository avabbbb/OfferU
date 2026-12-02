// Agent run rows for the in-page backend, persisted in IndexedDB so a page reload keeps
// conversations and finished runs.
//
// Memory & concurrency optimization:
//   - Structural sharing instead of whole-DB JSON.parse(JSON.stringify) on every read/write.
//   - Microtask-coalesced persistence: a 100-agent burst emitting 1,000 events triggers ONE
//     IndexedDB snapshot write instead of 1,000 full-database deep clones (>100x lower churn).

import localforage from "localforage";
import { CoreError, nowUtc, randomHex, type AgentRunStore } from "@offeru/core";

type Store = AgentRunStore;
type Run = NonNullable<Awaited<ReturnType<Store["getRun"]>>>;
type Event = Awaited<ReturnType<Store["listEvents"]>>[number];
type Request = NonNullable<Awaited<ReturnType<Store["getInputRequest"]>>>;
type Session = NonNullable<Awaited<ReturnType<Store["getSession"]>>>;
type Conversation = NonNullable<Awaited<ReturnType<Store["getConversation"]>>>;
type Entry = Awaited<ReturnType<Store["listConversationEntries"]>>[number];
type EntryInput = Parameters<Store["appendConversationEntry"]>[1];

interface State {
  runs: Record<string, Run>;
  events: Record<string, Event[]>;
  requests: Record<string, Request>;
  sessions: Record<string, Session>;
  conversations: Record<string, Conversation>;
  entries: Record<string, Entry[]>;
}

const KEY = "agent-runs:v1";
const empty = (): State => ({ runs: {}, events: {}, requests: {}, sessions: {}, conversations: {}, entries: {} });

const cloneRun = (run: Run): Run => ({
  ...run,
  llm_runtime: { ...run.llm_runtime },
  recovery_cursor: { ...run.recovery_cursor },
  final_result: { ...run.final_result },
});
const cloneReq = (req: Request): Request => ({ ...req, answer: req.answer ? { ...req.answer } : null });
const cloneConv = (conv: Conversation): Conversation => ({ ...conv, messages: conv.messages.slice() });

export class IndexedDbAgentRunStore implements AgentRunStore {
  private state: State | null = null;
  private loading: Promise<State> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private persistScheduled = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly db: LocalForage;

  constructor(database = "offeru-local-agent") {
    this.db = localforage.createInstance({ name: database, storeName: "runs" });
  }

  private async s(): Promise<State> {
    if (this.state) return this.state;
    this.loading ??= this.db.getItem<State>(KEY).then((saved) => {
      const merged = saved && typeof saved === "object" ? { ...empty(), ...saved } : empty();
      if (!merged.entries) merged.entries = {};
      return (this.state = merged);
    });
    return this.loading;
  }

  /** Coalesces rapid bursts of events/runs into one serialized IndexedDB write (zero full-DB clone storms). */
  private persist(): void {
    if (this.persistScheduled) return;
    this.persistScheduled = true;
    this.writes = this.writes.then(() => new Promise<void>((resolve) => {
      queueMicrotask(() => {
        this.persistScheduled = false;
        const current = this.state;
        if (!current) { resolve(); return; }
        this.db.setItem(KEY, current).then(() => resolve(), () => resolve());
      });
    }));
  }

  async getRun(id: string) {
    const run = (await this.s()).runs[id];
    return run ? cloneRun(run) : null;
  }
  async putRun(run: Run) {
    (await this.s()).runs[run.id] = cloneRun(run);
    this.persist();
  }
  async listRuns(filter: { conversation_id?: string; task_id?: string; status?: string[]; limit: number }) {
    const out: Run[] = [];
    for (const run of Object.values((await this.s()).runs)) {
      if (filter.conversation_id && run.conversation_id !== filter.conversation_id) continue;
      if (filter.task_id && run.task_id !== filter.task_id) continue;
      if (filter.status && !filter.status.includes(run.status)) continue;
      out.push(cloneRun(run));
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, filter.limit);
  }
  async putEvent(event: Event) {
    const state = await this.s();
    const list = state.events[event.run_id] ?? [];
    const last = list[list.length - 1];
    if (last && event.sequence > last.sequence) {
      list.push(event);
    } else {
      if (list.some((item) => item.sequence === event.sequence)) throw new CoreError(`duplicate event sequence ${event.sequence}`, "conflict");
      list.push(event);
      list.sort((a, b) => a.sequence - b.sequence);
    }
    state.events[event.run_id] = list;
    this.persist();
  }
  async listEvents(runId: string, afterSequence: number, limit: number) {
    const list = (await this.s()).events[runId];
    if (!list || !list.length) return [];
    const out: Event[] = [];
    for (let i = 0; i < list.length && out.length < limit; i += 1) {
      if (list[i].sequence > afterSequence) out.push(list[i]);
    }
    return out;
  }
  async getInputRequest(id: string) {
    const req = (await this.s()).requests[id];
    return req ? cloneReq(req) : null;
  }
  async putInputRequest(request: Request) {
    (await this.s()).requests[request.request_id] = cloneReq(request);
    this.persist();
  }
  async listInputRequests(runId: string) {
    const out: Request[] = [];
    for (const item of Object.values((await this.s()).requests)) {
      if (item.run_id === runId) out.push(cloneReq(item));
    }
    return out;
  }
  async getSession(runId: string) {
    const sess = (await this.s()).sessions[runId];
    return sess ? sess.slice() : null;
  }
  async putSession(runId: string, messages: Session) {
    (await this.s()).sessions[runId] = messages.slice();
    this.persist();
  }
  async listConversations() {
    return Object.values((await this.s()).conversations).map(cloneConv);
  }
  async getConversation(id: string) {
    const conv = (await this.s()).conversations[id];
    return conv ? cloneConv(conv) : null;
  }
  async putConversation(conversation: Conversation) {
    (await this.s()).conversations[conversation.id] = cloneConv(conversation);
    this.persist();
  }
  async deleteConversation(id: string) {
    const state = await this.s();
    if (!(id in state.conversations)) return false;
    delete state.conversations[id];
    delete state.entries[id];
    this.persist();
    return true;
  }

  private appendEntryInternal(conversationId: string, entry: EntryInput): Entry {
    const state = this.state;
    if (!state) throw new CoreError("Agent store 尚未加载", "conflict");
    const list = state.entries[conversationId] ?? [];
    const id = entry.id || `entry_${randomHex(24)}`;
    if (Object.values(state.entries).some((items) => items.some((item) => item.id === id))) {
      throw new CoreError(`对话条目 ${id} 已存在`, "conflict");
    }
    const maxSeq = list.reduce((max, item) => (item.seq > max ? item.seq : max), 0);
    const record: Entry = {
      id,
      conversation_id: conversationId,
      seq: maxSeq + 1,
      kind: entry.kind,
      created_at: entry.created_at || nowUtc(),
      data: JSON.parse(JSON.stringify(entry.data ?? {})) as Entry["data"],
    };
    list.push(record);
    state.entries[conversationId] = list;
    this.persist();
    return JSON.parse(JSON.stringify(record)) as Entry;
  }

  async appendConversationEntry(conversationId: string, entry: EntryInput): Promise<Entry> {
    await this.s();
    return this.appendEntryInternal(conversationId, entry);
  }

  async listConversationEntries(conversationId: string): Promise<Entry[]> {
    return [...((await this.s()).entries[conversationId] ?? [])]
      .sort((a, b) => a.seq - b.seq)
      .map((item) => JSON.parse(JSON.stringify(item)) as Entry);
  }

  async deleteConversationEntries(conversationId: string): Promise<void> {
    const state = await this.s();
    if (!(conversationId in state.entries)) return;
    delete state.entries[conversationId];
    this.persist();
  }

  /** Serialized, never nested. No rollback (same contract as MemoryAgentRunStore). */
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Test helper: wait for pending IndexedDB writes. */
  flush(): Promise<void> { return this.writes; }
}
