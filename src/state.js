import { Annotation } from "@langchain/langgraph";

const replace = (_old, next) => next;

export const State = Annotation.Root({
  request: Annotation({
    reducer: replace,
    default: () => ({ role: "", location: "", details: "" }),
  }),
  needsClarification: Annotation({ reducer: replace, default: () => false }),
  questions: Annotation({ reducer: replace, default: () => [] }),
  answers: Annotation({ reducer: replace, default: () => [] }),
  searchPlan: Annotation({ reducer: replace, default: () => null }),
  postings: Annotation({ reducer: replace, default: () => [] }),
  retryCount: Annotation({ reducer: replace, default: () => 0 }),

  // posting id -> { relevant, reason, skills }, filled by the screen node
  // merged across retries, so a posting is never screened twice
  screening: Annotation({
    reducer: (old, next) => ({ ...old, ...(next ?? {}) }),
    default: () => ({}),
  }),
  // how many screening batches ran and how many failed (added up across retries)
  screenStats: Annotation({
    reducer: (old, next) => ({
      batches: old.batches + (next?.batches ?? 0),
      failedBatches: old.failedBatches + (next?.failedBatches ?? 0),
    }),
    default: () => ({ batches: 0, failedBatches: 0 }),
  }),

  analysis: Annotation({ reducer: replace, default: () => null }),
  brief: Annotation({ reducer: replace, default: () => null }),
  // append-only log: nodes return new notes and they get added
  runNotes: Annotation({
    reducer: (old, next) => old.concat(next ?? []), // null/undefined must not break the log
    default: () => [],
  }),
});