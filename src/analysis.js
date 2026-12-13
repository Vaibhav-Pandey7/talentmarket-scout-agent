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
  "microsoft power bi": "power bi",
  "ms power bi": "power bi",
  "advanced excel": "excel",
  "tableau desktop": "tableau",
};

const GENERIC_SKILLS = new Set([
  "analytics",
  "reporting",
  "ai",
  "business intelligence",
  "data analytics",
  "data science",
  "data management",
  "data governance",
  "data analysis",
  "data",
  "analysis",
  "communication",
]);

const CURRENCY = {
  in: "INR",
  us: "USD",
  gb: "GBP",
  ca: "CAD",
  au: "AUD",
  de: "EUR",
  fr: "EUR",
  sg: "SGD",
};

const batchSchema = z.object({
  postings: z.array(
    z.object({
      id: z.string().describe("Copy the posting ID exactly"),
      reason: z.string().describe("One short sentence: does this posting match the researched role or a close variant, and why"),
      relevant: z.boolean().describe("true if the reason says it matches the role or a close variant; false only if the reason says it is a clearly different job"),
      skills: z.array(z.string()).max(12).describe("Specific tools, languages or techniques named in the posting"),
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
    disclosureShare: postings.length
      ? Number((values.length / postings.length).toFixed(2))
      : 0,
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
For each posting below return:
- id (copied exactly)
- relevant: true if the title is this role, a common variant of it, or a closely related role
  (for example Business Analyst or BI Analyst for a Data Analyst search).
  Set false ONLY if it is clearly a different profession (for example sales, nursing,
  driving, or a software engineer). If unsure, set true.
- reason: why it is not relevant, or an empty string if it is relevant
- skills: up to 12 concrete tools, languages, platforms or techniques it names
  (e.g. SQL, Python, Power BI, Tableau, Excel, Snowflake, ETL).
  Do NOT return job-function words such as analytics, reporting, data science,
  business intelligence or AI. No soft skills.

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
    if (postings.length === 0) {
    return {
      analysis: {
        totalFetched: 0,
        relevantPostings: 0,
        batches: 0,
        postingsWithSkills: 0,
        failedBatches: 0,
        recency: { last7Days: 0, medianAgeDays: null },
        topEmployers: [],
        salary: {
          disclosedCount: 0,
          disclosureShare: 0,
          median: null,
          p25: null,
          p75: null,
          currency: CURRENCY[country] ?? null,
          period: "year",
        },
        topSkills: [],
      },
      notes: ["No postings were found, so there was nothing to analyse"],
    };
  }
  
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
  notes.push(
    `Analysed ${postings.length} postings in ${batches.length} batches (${failedBatches} failed)`,
  );

  // postings the model marked irrelevant are dropped; missing ones stay in
  const relevant = info.size
    ? postings.filter((p) => info.get(p.id)?.relevant !== false)
    : postings;
  if (!info.size)
    notes.push("Skill extraction failed for all batches, skills left empty");
  notes.push(`Relevant postings: ${relevant.length} of ${postings.length}`);
  const dropped = postings.filter((p) => info.get(p.id)?.relevant === false);
  if (dropped.length) {
    const examples = dropped
      .slice(0, 5)
      .map((p) => `${p.title} at ${p.company} (${info.get(p.id).reason || "no reason"})`)
      .join("; ");
    notes.push(`Dropped as not relevant: ${dropped.length}, e.g. ${examples}`);
  }

  // skills counted once per posting
  const skillCounts = new Map();
  let withSkills = 0;
  for (const p of relevant) {
    const item = info.get(p.id);
    if (!item) continue;
    withSkills++;
    const unique = new Set(
      item.skills
        .map(normalizeSkill)
        .filter((k) => k && !GENERIC_SKILLS.has(k)),
    );
    for (const skill of unique)
      skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
  }
  let topSkills = [];
  if (withSkills === 0) {
    notes.push("No postings had skill data (all batches failed or returned nothing), so skills are empty");
  } else {
    topSkills = [...skillCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([skill, count]) => ({
        skill,
        count,
        share: Number((count / withSkills).toFixed(2)),
      }));
    if (topSkills.length === 0) {
      notes.push("Skills were extracted but none were specific enough to count, so skills are empty");
    }
  }

  const analysis = {
    totalFetched: postings.length,
    relevantPostings: relevant.length,
    batches: batches.length,
    postingsWithSkills: withSkills,
    failedBatches,
    recency: recencyStats(relevant),
    topEmployers: topEmployers(relevant),
    salary: {
      ...salaryStats(relevant),
      currency: CURRENCY[country] ?? null,
      period: "year",
    },
    topSkills,
  };
  return { analysis, notes };
}
