import { z } from "zod";
import { model } from "./llm.js";
 
const BATCH_SIZE = 25;

const SKILL_ALIASES = {
  postgres: "postgresql",
  "ms excel": "excel",
  "microsoft excel": "excel",
  powerbi: "power bi",
  "power-bi": "power bi",
  js: "javascript",
  nodejs: "node.js",
  node: "node.js",
  ml: "machine learning",
};

const CURRENCY = { in: "INR", us: "USD", gb: "GBP", ca: "CAD", au: "AUD", de: "EUR", fr: "EUR", sg: "SGD" };

const batchSchema = z.object({
  postings: z.array(
    z.object({
      id: z.string().describe("Copy the posting ID exactly"),
      relevant: z.boolean().describe("true if the job is really the researched role or very close to it"),
      skills: z.array(z.string()).max(12).describe("Specific skills, tools or technologies named in the posting"),
    })
  ),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}

function salaryStats(postings) {
  const values = postings
    .filter((p) => !p.salaryPredicted)
    .map((p) => {
      if (p.salaryMin && p.salaryMax) return (p.salaryMin + p.salaryMax) / 2;
      return p.salaryMin || p.salaryMax || null;
    })
    .filter((v) => v && v > 0)
    .sort((a, b) => a - b);

  return {
    disclosedCount: values.length,
    disclosureShare: postings.length ? Number((values.length / postings.length).toFixed(2)) : 0,
    median: percentile(values, 0.5),
    p25: percentile(values, 0.25),
    p75: percentile(values, 0.75),
  };
}

function recencyStats(postings) {
  const ages = postings
    .map((p) => (Date.now() - new Date(p.created).getTime()) / 86400000)
    .filter((a) => Number.isFinite(a))
    .sort((a, b) => a - b);
  return {
    last7Days: ages.filter((a) => a <= 7).length,
    medianAgeDays: ages.length ? Math.round(percentile(ages, 0.5)) : null,
  };
}

function topEmployers(postings, n = 5) {
  const counts = new Map();
  for (const p of postings) {
    if (p.company === "Unknown") continue;
    counts.set(p.company, (counts.get(p.company) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, count]) => ({ name, count }));
}

async function extractBatch(batch, role) {
  const text = batch
    .map((p) => `ID: ${p.id}\nTitle: ${p.title}\nDescription: ${p.description}`)
    .join("\n---\n");
  const prompt = `Role being researched: ${role}
For each posting below return its id (copied exactly), whether it is relevant to that role,
and up to 12 specific skills, tools or technologies it names (e.g. SQL, Power BI, Excel).
No soft skills and no generic words.

${text}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await model.withStructuredOutput(batchSchema).invoke(prompt);
    } catch (err) {
      if (attempt === 2) return null;
      await sleep(1500 * attempt);
    }
  }
}

function normalizeSkill(raw) {
  const s = String(raw).toLowerCase().trim();
  return SKILL_ALIASES[s] ?? s;
}

export async function runAnalysis(postings, role, country) {
  const notes = [];
  const batches = [];
  for (let i = 0; i < postings.length; i += BATCH_SIZE) {
    batches.push(postings.slice(i, i + BATCH_SIZE));
  }

  const info = new Map();
  let failedBatches = 0;
  for (const batch of batches) {
    const out = await extractBatch(batch, role);
    if (!out) {
      failedBatches++;
      continue;
    }
    for (const item of out.postings) info.set(String(item.id), item);
  }
  notes.push(`Analysed ${postings.length} postings in ${batches.length} batches (${failedBatches} failed)`);

  // postings the model marked irrelevant are dropped; missing ones stay in
  const relevant = info.size ? postings.filter((p) => info.get(p.id)?.relevant !== false) : postings;
  if (!info.size) notes.push("Skill extraction failed for all batches, skills left empty");
  notes.push(`Relevant postings: ${relevant.length} of ${postings.length}`);

  // skills counted once per posting
  const skillCounts = new Map();
  let withSkills = 0;
  for (const p of relevant) {
    const item = info.get(p.id);
    if (!item) continue;
    withSkills++;
    const unique = new Set(item.skills.map(normalizeSkill));
    for (const skill of unique) skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
  }
  const topSkills = [...skillCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([skill, count]) => ({
      skill,
      count,
      share: Number((count / withSkills).toFixed(2)),
    }));

  const analysis = {
    totalFetched: postings.length,
    relevantPostings: relevant.length,
    batches: batches.length,
    failedBatches,
    recency: recencyStats(relevant),
    topEmployers: topEmployers(relevant),
    salary: { ...salaryStats(relevant), currency: CURRENCY[country] ?? null, period: "year" },
    topSkills,
  };
  return { analysis, notes };
}