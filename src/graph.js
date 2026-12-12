import { StateGraph, START, END, MemorySaver, interrupt } from "@langchain/langgraph";
import { State } from "./state.js";

const intake = async (s) => ({
  runNotes: [`Request: ${s.request.role} in ${s.request.location}`],
});

// STUB: later the LLM decides this
const checkClarity = async (s) => {
  const vague = s.request.role.trim().toLowerCase() === "engineer";
  return {
    needsClarification: vague,
    questions: vague
      ? ["Which kind of engineer (software, civil, mechanical)?", "Whole state or a specific city?"]
      : [],
  };
};

const clarify = async (s) => {
  const answers = interrupt({ questions: s.questions }); // graph pauses here
  return {
    answers,
    runNotes: [`Asked ${s.questions.length} questions`, `Answers: ${JSON.stringify(answers)}`],
  };
};

const plan = async (s) => ({
  searchPlan: { titles: [s.request.role], location: s.request.location, target: 50 },
});

// STUB: fake data, few postings first, more after broadening
const fetchPostings = async (s) => {
  const n = s.retryCount === 0 ? 3 : 40;
  return {
    postings: Array.from({ length: n }, (_, i) => ({ id: i, title: s.request.role })),
    runNotes: [`Fetched ${n} postings (retry ${s.retryCount})`],
  };
};

const broaden = async (s) => ({
  retryCount: s.retryCount + 1,
  runNotes: [`Too few postings, broadening search (retry ${s.retryCount + 1})`],
});

const analyze = async (s) => ({ analysis: { count: s.postings.length } });

const writeBrief = async (s) => ({
  brief: { summary: `Stub brief based on ${s.analysis.count} postings` },
});

// the two routing decisions
const routeAfterClarity = (s) => (s.needsClarification ? "clarify" : "plan");
const routeAfterFetch = (s) =>
  s.postings.length < 10 && s.retryCount < 2 ? "broaden" : "analyze";

export const graph = new StateGraph(State)
  .addNode("intake", intake)
  .addNode("checkClarity", checkClarity)
  .addNode("clarify", clarify)
  .addNode("plan", plan)
  .addNode("fetch", fetchPostings)
  .addNode("broaden", broaden)
  .addNode("analyze", analyze)
  .addNode("writeBrief", writeBrief)
  .addEdge(START, "intake")
  .addEdge("intake", "checkClarity")
  .addConditionalEdges("checkClarity", routeAfterClarity, { clarify: "clarify", plan: "plan" })
  .addEdge("clarify", "plan")
  .addEdge("plan", "fetch")
  .addConditionalEdges("fetch", routeAfterFetch, { broaden: "broaden", analyze: "analyze" })
  .addEdge("broaden", "fetch")
  .addEdge("analyze", "writeBrief")
  .addEdge("writeBrief", END)
  .compile({ checkpointer: new MemorySaver() });