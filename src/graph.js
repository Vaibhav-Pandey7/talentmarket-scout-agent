import { StateGraph, START, END, MemorySaver, interrupt } from "@langchain/langgraph";
import { z } from "zod";
import { State } from "./state.js";
import { model } from "./llm.js";
import { searchJobsTool, searchJobsPaged } from "./tools/adzuna.js";
import { screenPostings, relevantPostings, computeAnalysis } from "./analysis.js";
import { buildBrief } from "./brief.js";

// ---------- constants ----------

const ADZUNA_COUNTRIES = ["au", "at", "br", "ca", "de", "fr", "gb", "in", "it", "mx", "nl", "nz", "pl", "sg", "us", "za"];

const COUNTRY_ALIASES = {
  india: "in",
  usa: "us",
  "united states": "us",
  uk: "gb",
  "united kingdom": "gb",
};

// minimum number of RELEVANT postings before we stop broadening
const MIN_RELEVANT = 30;
const MAX_RETRIES = 2;

// returns a valid lowercase country code, or the fallback
function cleanCountry(value, fallback = null) {
  const cleaned = String(value ?? "").toLowerCase().trim();
  const mapped = COUNTRY_ALIASES[cleaned] ?? cleaned;
  return ADZUNA_COUNTRIES.includes(mapped) ? mapped : fallback;
}

// ---------- intake and clarify (pause 1) ----------

const intake = async (s) => ({
  runNotes: [`Request: ${s.request.role} in ${s.request.location}`],
});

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
  return {
    needsClarification: vague,
    questions: vague ? result.questions : [],
    runNotes: vague ? [] : ["Request was clear, so no clarifying questions were needed"],
  };
};

const clarify = async (s) => {
  const answers = interrupt({ kind: "clarify", questions: s.questions }); // graph pauses here
  const qa = s.questions.map((q, i) => `Q: ${q}\nA: ${answers[i] ?? ""}`).join("\n");
  return {
    answers,
    request: { ...s.request, details: `${s.request.details}\n${qa}`.trim() },
    runNotes: [
      `Clarifying questions asked: ${JSON.stringify(s.questions)}`,
      `Answers given: ${JSON.stringify(answers)}`,
    ],
  };
};

// ---------- plan and review (pause 2) ----------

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

  const country = cleanCountry(raw.country);
  const searchPlan = { ...raw, country: country ?? "in", requestedLocation: raw.location };

  return {
    searchPlan,
    runNotes: [
      `Plan: ${JSON.stringify(searchPlan)}`,
      ...(country ? [] : [`Unrecognised country "${raw.country}", defaulted to "in"`]),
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
    const searchPlan = {
      ...s.searchPlan,
      ...raw,
      country: cleanCountry(raw.country, s.searchPlan.country),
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

// ---------- fetch ----------

const fetchPostings = async (s) => {
  const p = s.searchPlan;
  const notes = [];
  const broader =
    s.retryCount > 0
      ? "Earlier searches found too few relevant postings, so also try broader or related titles."
      : "";

  // the model chooses which title variants to search (tool calling)
  let calls = [];
  try {
    const ai = await model.bindTools([searchJobsTool]).invoke(
      `Use the search_jobs tool to collect postings for this plan: ${JSON.stringify(p)}.
Call it once per title variant. ${broader}`
    );
    calls = ai.tool_calls ?? [];
  } catch (err) {
    notes.push(`Tool calling failed (${err.message}), searching the planned titles instead`);
  }

  // location, country and date range always come from the plan, so broadening cannot be ignored
  const roles = calls.length ? calls.map((c) => c.args?.role).filter(Boolean) : p.titles;
  const uniqueRoles = [...new Set(roles)].slice(0, 5);
  const argsList = uniqueRoles.map((role) => ({
    role,
    location: p.location,
    country: p.country,
    maxDaysOld: p.maxDaysOld,
  }));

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

// ---------- screen: relevance + skills, only for postings not screened yet ----------

const screen = async (s) => {
  const role = s.searchPlan.titles[0];
  // after broadening, related titles also count as relevant
  const roleForScreening =
    s.retryCount > 0 ? `${role}, or any of these related roles: ${s.searchPlan.titles.join(", ")}` : role;

  const todo = s.postings.filter((p) => !(p.id in s.screening));
  const { screening, stats, notes } = await screenPostings(todo, roleForScreening);

  const merged = { ...s.screening, ...screening };
  const relevantCount = relevantPostings(s.postings, merged, role).length;

  return {
    screening,
    screenStats: stats,
    runNotes: [...notes, `Relevant postings so far: ${relevantCount} of ${s.postings.length}`],
  };
};

// ---------- broaden ----------

const broadenSchema = z.object({
  location: z.string().describe("Wider location. Empty string means the whole country."),
  titles: z.array(z.string()).min(1).max(4).describe("Related or more general job titles"),
});

const broaden = async (s) => {
  const step = s.retryCount + 1;
  const p = s.searchPlan;
  const original = p.titles[0];
  let searchPlan = { ...p, maxDaysOld: p.maxDaysOld * 2 };
  let note = `Too few relevant postings, broadening search (retry ${step}): longer date range`;

  try {
    const wider = await model.withStructuredOutput(broadenSchema).invoke(
      `A job search found too few relevant postings.
Current plan: ${JSON.stringify(p)}
This is broadening attempt ${step} of ${MAX_RETRIES}.
${
  step === 1
    ? "Widen the location to the surrounding state or region, and add 2-3 related or more general titles."
    : "Search the whole country (location as an empty string) and use broad, general titles for this kind of work."
}
Keep the same job family. Return at most 4 titles.`
    );
    const titles = [original, ...wider.titles.filter((t) => t !== original)].slice(0, 5);
    searchPlan = { ...searchPlan, location: wider.location, titles };
    note = `Too few relevant postings, broadening search (retry ${step}): location "${wider.location || "whole country"}", titles ${JSON.stringify(titles)}`;
  } catch (err) {
    note += " (model could not suggest wider titles, kept the old ones)";
  }

  return { retryCount: step, searchPlan, runNotes: [note] };
};

// ---------- analyze and write the brief ----------

const analyze = async (s) => {
  const { analysis, notes } = computeAnalysis(
    s.postings,
    s.screening,
    s.searchPlan.titles[0],
    s.searchPlan.country,
    s.screenStats
  );
  return { analysis, runNotes: notes };
};

const writeBrief = async (s) => ({ brief: await buildBrief(s) });

// ---------- the two routing decisions ----------

// decision 1: is the request clear?
const routeAfterClarity = (s) => (s.needsClarification ? "clarify" : "plan");

// decision 2: do we have enough RELEVANT postings?
const routeAfterScreen = (s) => {
  const relevant = relevantPostings(s.postings, s.screening, s.searchPlan.titles[0]).length;
  return relevant < MIN_RELEVANT && s.retryCount < MAX_RETRIES ? "broaden" : "analyze";
};

export const graph = new StateGraph(State)
  .addNode("intake", intake)
  .addNode("checkClarity", checkClarity)
  .addNode("clarify", clarify)
  .addNode("plan", plan)
  .addNode("reviewPlan", reviewPlan)
  .addNode("fetch", fetchPostings)
  .addNode("screen", screen)
  .addNode("broaden", broaden)
  .addNode("analyze", analyze)
  .addNode("writeBrief", writeBrief)
  .addEdge(START, "intake")
  .addEdge("intake", "checkClarity")
  .addConditionalEdges("checkClarity", routeAfterClarity, { clarify: "clarify", plan: "plan" })
  .addEdge("clarify", "plan")
  .addEdge("plan", "reviewPlan")
  .addEdge("reviewPlan", "fetch")
  .addEdge("fetch", "screen")
  .addConditionalEdges("screen", routeAfterScreen, { broaden: "broaden", analyze: "analyze" })
  .addEdge("broaden", "fetch")
  .addEdge("analyze", "writeBrief")
  .addEdge("writeBrief", END)
  .compile({ checkpointer: new MemorySaver() });