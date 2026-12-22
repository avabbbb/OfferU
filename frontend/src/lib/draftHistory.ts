// Draft-form undo/redo engine shared by the hand-account confirmation cards.
//
// Typing is coalesced into one undo step per burst; an explicit snapshot (an AI
// rewrite, a chip insertion) always lands as its own step. Pure logic only: the
// React binding lives in useDraftHistory at the bottom and the engine is tested
// without a DOM.

import { useRef, useSyncExternalStore } from "react";

export interface DraftHistorySnapshot<T> {
  value: T;
  canUndo: boolean;
  canRedo: boolean;
}

export interface DraftHistoryOptions {
  /** Quiet period that ends one typing burst. */
  debounceMs?: number;
  /** Undo stack cap; older steps are dropped first. */
  limit?: number;
}

export interface DraftHistory<T> {
  getSnapshot(): DraftHistorySnapshot<T>;
  set(next: T | ((previous: T) => T)): void;
  /** Commit `next` as one explicit undoable step (AI rewrite / preset). */
  replace(next: T): void;
  undo(): void;
  redo(): void;
  reset(next: T): void;
  /** Close the current typing burst now (tests, submit). */
  flush(): void;
  subscribe(listener: () => void): () => void;
}

const DEFAULT_DEBOUNCE_MS = 450;
const DEFAULT_LIMIT = 50;

export function createDraftHistory<T>(initial: T, options: DraftHistoryOptions = {}): DraftHistory<T> {
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIMIT));
  let current = initial;
  let pendingBase: T | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let undoStack: T[] = [];
  let redoStack: T[] = [];
  let cached: DraftHistorySnapshot<T> | null = null;
  const listeners = new Set<() => void>();

  const canUndo = () => undoStack.length > 0 || (pendingBase !== null && !Object.is(pendingBase, current));
  const canRedo = () => redoStack.length > 0;

  const notify = () => {
    cached = null;
    for (const listener of listeners) listener();
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const pushUndo = (value: T) => {
    undoStack.push(value);
    if (undoStack.length > limit) undoStack = undoStack.slice(undoStack.length - limit);
  };

  const commitPending = () => {
    clearTimer();
    if (pendingBase === null) return false;
    const base = pendingBase;
    pendingBase = null;
    if (Object.is(base, current)) return false;
    pushUndo(base);
    return true;
  };

  return {
    getSnapshot() {
      if (!cached) cached = { value: current, canUndo: canUndo(), canRedo: canRedo() };
      return cached;
    },
    set(next) {
      const value = typeof next === "function" ? (next as (previous: T) => T)(current) : next;
      if (Object.is(value, current)) return;
      if (pendingBase === null) {
        pendingBase = current;
        redoStack = [];
      }
      current = value;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (commitPending()) notify();
      }, debounceMs);
      notify();
    },
    replace(next) {
      commitPending();
      if (Object.is(next, current)) {
        notify();
        return;
      }
      pushUndo(current);
      redoStack = [];
      current = next;
      notify();
    },
    undo() {
      const hadPending = commitPending();
      if (!undoStack.length) {
        if (hadPending) notify();
        return;
      }
      redoStack.push(current);
      current = undoStack.pop() as T;
      notify();
    },
    redo() {
      const hadPending = commitPending();
      if (!redoStack.length) {
        if (hadPending) notify();
        return;
      }
      pushUndo(current);
      current = redoStack.pop() as T;
      notify();
    },
    reset(next) {
      clearTimer();
      pendingBase = null;
      undoStack = [];
      redoStack = [];
      current = next;
      notify();
    },
    flush() {
      if (commitPending()) notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** React binding: value + undo/redo flags, re-rendering on engine changes. */
export function useDraftHistory<T>(initial: T, options: DraftHistoryOptions = {}): {
  value: T;
  setValue: DraftHistory<T>["set"];
  replace: DraftHistory<T>["replace"];
  undo: DraftHistory<T>["undo"];
  redo: DraftHistory<T>["redo"];
  reset: DraftHistory<T>["reset"];
  flush: DraftHistory<T>["flush"];
  canUndo: boolean;
  canRedo: boolean;
} {
  // The engine identity only depends on the first mount; forms call reset() when the record changes.
  const engineRef = useRef<DraftHistory<T> | null>(null);
  if (!engineRef.current) engineRef.current = createDraftHistory(initial, options);
  const engine = engineRef.current;
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  return {
    value: snapshot.value,
    setValue: engine.set,
    replace: engine.replace,
    undo: engine.undo,
    redo: engine.redo,
    reset: engine.reset,
    flush: engine.flush,
    canUndo: snapshot.canUndo,
    canRedo: snapshot.canRedo,
  };
}
