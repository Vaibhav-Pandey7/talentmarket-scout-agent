import { StateGraph, START, END, MemorySaver, interrupt } from "@langchain/langgraph";
import { State } from "./state.js";
import { z } from "zod";
import { model } from "./llm.js";
import { searchJobsTool, searchJobsRaw , searchJobsPaged} from "./tools/adzuna.js";
import { runAnalysis } from "./analysis.js";
import { buildBrief } from "./brief.js";

const intake = async (s) => ({
  runNotes: [`Request: ${s.request.role} in ${s.request.location}`],
});

// STUB: later the LLM decides this
// const checkClarity = async (s) => {
//   const vague = s.request.role.trim().toLowerCase() === "engineer";
//   return {
//     needsClarification: vague,
//     questions: vague
//       ? ["Which kind of engineer (software, civil, mechanical)?", "Whole state or a specific city?"]
//       : [],
//   };
// };

// const clarify = async (s) => {
//   const answers = interrupt({ questions: s.questions }); // graph pauses here
//   return {
//     answers,
//     runNotes: [`Asked ${s.questions.length} questions`, `Answers: ${JSON.stringify(answers)}`],
//   };
// };

// const plan = async (s) => ({
//   searchPlan: { titles: [s.request.role], location: s.request.location, target: 50 },
// });

// // STUB: fake data, few postings first, more after broadening
// const fetchPostings = async (s) => {
//   const n = s.retryCount === 0 ? 3 : 40;
//   return {
//     postings: Array.from({ length: n }, (_, i) => ({ id: i, title: s.request.role })),
//     runNotes: [`Fetched ${n} postings (retry ${s.retryCount})`],
//   };
// };

// const broaden = async (s) => ({
//   retryCount: s.retryCount + 1,
//   runNotes: [`Too few postings, broadening search (retry ${s.retryCount + 1})`],
// });

const clarifySchema = z.object({
  isClear: z.boolean().describe("true if role and location are specific enough to search"),
  questions: z.array(z.string()).max(3).describe("1-3 short questions, empty if clear"),
});

const checkClarity = async (s) => {
  const result = await model.withStructuredOutput(clarifySchema).invoke(
   `A user wants a job market report for hiring.
Role: ${s.request.role}
Location: ${s.request.location}
Details: ${s.request.details || "none"}

Decide if this is specific enough to search real job postings.
Rules:
- Ignore typos. If a sensible job title and a location are given, it is clear.
- Do NOT ask about seniority, industry, salary or skills. Those are optional.
- Ask only if the role could mean very different jobs (e.g. "Engineer" could be software, civil or mechanical), or the location is too broad to search (e.g. a whole state or country).
- Ask at most 3 questions.`
  );
  const vague = !result.isClear && result.questions.length > 0;
  return { needsClarification: vague, questions: vague ? result.questions : [] };
};

const clarify = async (s) => {
  const answers = interrupt({ kind: "clarify", questions: s.questions }); // graph pauses here
  const qa = s.questions.map((q, i) => `Q: ${q}\nA: ${answers[i] ?? ""}`).join("\n");
  return {
    answers,
    request: { ...s.request, details: `${s.request.details}\n${qa}`.trim() },
    runNotes: [`Asked ${s.questions.length} questions`, `Answers: ${JSON.stringify(answers)}`],
  };
};

const ADZUNA_COUNTRIES = ["au", "at", "br", "ca", "de", "fr", "gb", "in", "it", "mx", "nl", "nz", "pl", "sg", "us", "za"];

const COUNTRY_ALIASES = {
  india: "in",
  usa: "us",
  "united states": "us",
  uk: "gb",
  "united kingdom": "gb",
};

const planSchema = z.object({
  titles: z.array(z.string()).min(1).max(4).describe("Job title variants to search"),
  location: z.string().describe("City or region to search"),
  country: z.string().describe("Country of the location as a lowercase code, e.g. in, us, gb"),
  maxDaysOld: z.number().describe("How recent postings must be, in days"),
  target: z.number().describe("Target number of postings"),
});

const plan = async (s) => {
  const raw = await model.withStructuredOutput(planSchema).invoke(
    `Make a job search plan for this hiring request.
Role: ${s.request.role}
Location: ${s.request.location}
Details and clarifications: ${s.request.details || "none"}

Rules:
- The FIRST title must be the plain role with typos fixed and no seniority words (e.g. "Data Analyst").
- The other titles are close variants of the same job (2-4 titles in total).
- Do not add words like "Entry Level" or "Junior" to titles just because the user mentioned seniority.
- Give a country code, maxDaysOld around 30, and a target of 50-100.`
  );

  const cleaned = String(raw.country).toLowerCase().trim();
  const mapped = COUNTRY_ALIASES[cleaned] ?? cleaned;
  const valid = ADZUNA_COUNTRIES.includes(mapped);

    const searchPlan = { ...raw, country: valid ? mapped : "in", requestedLocation: raw.location };

  return {
    searchPlan,
    runNotes: [
      `Plan: ${JSON.stringify(searchPlan)}`,
      ...(valid ? [] : [`Unrecognised country "${raw.country}", defaulted to "in"`]),
    ],
  };
};

const editSchema = z.object({
  titles: z.array(z.string()).min(1).max(5).describe("Job title variants to search"),
  location: z.string().describe("City or region to search"),
  country: z.string().describe("Country as a lowercase code, e.g. in, us, gb"),
  maxDaysOld: z.number().describe("How recent postings must be, in days"),
  target: z.number().describe("Target number of postings"),
});

// SECOND PAUSE: the user approves or edits the plan before any fetching
const reviewPlan = async (s) => {
  if (process.env.AUTO_APPROVE_PLAN === "true") {
    return { runNotes: ["Search plan auto-approved (AUTO_APPROVE_PLAN is on)"] };
  }

  const decision = interrupt({ kind: "review_plan", plan: s.searchPlan }); // graph pauses here

  const instruction = String(decision?.instruction ?? "").trim();
  if (decision?.approve || !instruction) {
    return { runNotes: ["Search plan approved by the user"] };
  }

  try {
    const raw = await model.withStructuredOutput(editSchema).invoke(
      `Here is a job search plan: ${JSON.stringify(s.searchPlan)}
The user wants this change: "${instruction}"
Return the full updated plan. Change only what the user asked for.
Keep the first title as it is unless the user asks to change it.`
    );
    const cleaned = String(raw.country).toLowerCase().trim();
    const mapped = COUNTRY_ALIASES[cleaned] ?? cleaned;
    const valid = ADZUNA_COUNTRIES.includes(mapped);

    const searchPlan = {
      ...s.searchPlan,
      ...raw,
      country: valid ? mapped : s.searchPlan.country,
      requestedLocation: raw.location || s.searchPlan.requestedLocation,
    };
    return {
      searchPlan,
      runNotes: [`Plan edited by the user ("${instruction}"): ${JSON.stringify(searchPlan)}`],
    };
  } catch (err) {
    return {
      runNotes: [`Could not apply the user's edit ("${instruction}"), kept the original plan`],
    };
  }
};

const fetchPostings = async (s) => {
  const p = s.searchPlan;
  const broader =
    s.retryCount > 0
      ? "Earlier searches found too few postings, so also try broader or related titles."
      : "";
  const ai = await model.bindTools([searchJobsTool]).invoke(
    `Use the search_jobs tool to collect postings for this plan: ${JSON.stringify(p)}.
Call it once per title variant. ${broader}`
  );

  const calls = ai.tool_calls ?? [];
    const argsList = (calls.length
    ? calls.map((c) => c.args)
    : p.titles.map((t) => ({ role: t }))
  ).map((a) => ({
    ...a,
    location: p.location,
    country: p.country,
    maxDaysOld: p.maxDaysOld,
  }));

  const notes = [];
  const found = [];
  for (const args of argsList) {
    try {
      const r = await searchJobsPaged(args);
      found.push(...r.postings);
      notes.push(`Searched "${args.role}" in ${args.location || "whole country"}: ${r.postings.length} of ${r.total}`);
    } catch (err) {
      notes.push(`Search failed for "${args.role}": ${err.message}`);
    }
  }

  // dedupe by id, then by title + company + location
  const seenIds = new Set();
  const seenKeys = new Set();
  const postings = [];
  for (const job of [...s.postings, ...found]) {
    const key = `${job.title}|${job.company}|${job.location}`.toLowerCase();
    if (seenIds.has(job.id) || seenKeys.has(key)) continue;
    seenIds.add(job.id);
    seenKeys.add(key);
    postings.push(job);
  }
  notes.push(`After dedupe: ${postings.length} unique postings`);
  return { postings, runNotes: notes };
};

const broadenSchema = z.object({
  location: z.string().describe("Wider location. Empty string means the whole country."),
  titles: z.array(z.string()).min(1).max(4).describe("Related or more general job titles"),
});

const broaden = async (s) => {
  const step = s.retryCount + 1;
  const p = s.searchPlan;
  const original = p.titles[0];
  let searchPlan = { ...p, maxDaysOld: p.maxDaysOld * 2 };
  let note = `Too few postings, broadening search (retry ${step}): longer date range`;

  try {
    const wider = await model.withStructuredOutput(broadenSchema).invoke(
      `A job search found too few postings.
Current plan: ${JSON.stringify(p)}
This is broadening attempt ${step} of 2.
${
  step === 1
    ? "Widen the location to the surrounding state or region, and add 2-3 related or more general titles."
    : "Search the whole country (location as an empty string) and use broad, general titles for this kind of work."
}
Keep the same job family. Return at most 4 titles.`
    );
    const titles = [original, ...wider.titles.filter((t) => t !== original)].slice(0, 5);
    searchPlan = { ...searchPlan, location: wider.location, titles };
    note = `Too few postings, broadening search (retry ${step}): location "${wider.location || "whole country"}", titles ${JSON.stringify(titles)}`;
  } catch (err) {
    note += " (model could not suggest wider titles, kept the old ones)";
  }

  return { retryCount: step, searchPlan, runNotes: [note] };
};

const analyze = async (s) => {
  const { analysis, notes } = await runAnalysis(s.postings, s.request.role, s.searchPlan.country);
  return { analysis, runNotes: notes };
};

// STUB, replaced when we write the real brief
// const writeBrief = async (s) => ({
//   brief: { summary: "Stub brief", analysis: s.analysis },
// });

const writeBrief = async (s) => ({ brief: await buildBrief(s) });

// the two routing decisions
const routeAfterClarity = (s) => (s.needsClarification ? "clarify" : "plan");
const MIN_POSTINGS = 30;

const routeAfterFetch = (s) =>
  s.postings.length < MIN_POSTINGS && s.retryCount < 2 ? "broaden" : "analyze";

export const graph = new StateGraph(State)
  .addNode("intake", intake)
  .addNode("checkClarity", checkClarity)
  .addNode("clarify", clarify)
  .addNode("plan", plan)
  .addNode("reviewPlan", reviewPlan)
  .addNode("fetch", fetchPostings)
  .addNode("broaden", broaden)
  .addNode("analyze", analyze)
  .addNode("writeBrief", writeBrief)
  .addEdge(START, "intake")
  .addEdge("intake", "checkClarity")
  .addConditionalEdges("checkClarity", routeAfterClarity, { clarify: "clarify", plan: "plan" })
  .addEdge("clarify", "plan")
  .addEdge("plan", "reviewPlan")
  .addEdge("reviewPlan", "fetch")
  .addConditionalEdges("fetch", routeAfterFetch, { broaden: "broaden", analyze: "analyze" })
  .addEdge("broaden", "fetch")
  .addEdge("analyze", "writeBrief")
  .addEdge("writeBrief", END)
  .compile({ checkpointer: new MemorySaver() });