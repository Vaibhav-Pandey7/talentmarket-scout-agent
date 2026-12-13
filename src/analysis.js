import { z } from "zod";
import { model } from "./llm.js";

const BATCH_SIZE = 25;
const CONCURRENCY = 1;

// titles with these words are not trusted by the title shortcut; the model decides instead
const NOT_THE_JOB = /ai trainer|training program|instructor|facilitator/i;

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
  "modelling",
  "data pipelines",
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

// A pay figure below these amounts cannot be a yearly salary, so it is treated as hourly
const HOURLY_BELOW = {
  INR: 3000,
  USD: 300,
  GBP: 200,
  CAD: 300,
  AUD: 300,
  EUR: 200,
  SGD: 300,
};
const HOURS_PER_YEAR = 2080; // 40 hours x 52 weeks

const batchSchema = z.object({
  postings: z.array(
    z.object({
      id: z.string().describe("Copy the posting ID exactly"),
      reason: z
        .string()
        .describe("One short sentence: does this posting match the researched role or a close variant, and why"),
      relevant: z
        .boolean()
        .describe("true if the reason says it matches the role or a close variant; false only if the reason says it is a clearly different job"),
      skills: z
        .array(z.string())
        .max(12)
        .describe("Specific tools, languages or techniques named in the posting"),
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

function salaryStats(postings, currency) {
  const limit = HOURLY_BELOW[currency] ?? null;
  let convertedFromHourly = 0;
  const values = [];

  for (const p of postings) {
    if (p.salaryPredicted) continue; // Adzuna's estimates are not real disclosed pay
    const raw =
      p.salaryMin && p.salaryMax
        ? (p.salaryMin + p.salaryMax) / 2
        : p.salaryMin || p.salaryMax || null;
    if (!raw || raw <= 0) continue;

    if (limit && raw < limit) {
      values.push(raw * HOURS_PER_YEAR); // looks hourly: convert to a yearly amount
      convertedFromHourly++;
    } else {
      values.push(raw); // assumed to be yearly already
    }
  }
  values.sort((a, b) => a - b);

  return {
    disclosedCount: values.length,
    disclosureShare: postings.length ? Number((values.length / postings.length).toFixed(2)) : 0,
    median: percentile(values, 0.5),
    p25: percentile(values, 0.25),
    p75: percentile(values, 0.75),
    convertedFromHourly,
  };
}

function recencyStats(postings) {
  const ages = postings
    .map((p) => (Date.now() - new Date(p.created).getTime()) / 86400000)
    .filter((a) => Number.isFinite(a) && a >= 0)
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

function normalizeSkill(raw) {
  const s = String(raw).toLowerCase().trim();
  return SKILL_ALIASES[s] ?? s;
}

// Sends one batch to the model. Only results whose ID belongs to THIS batch are kept.
async function extractBatch(batch, role) {
  const allowedIds = new Set(batch.map((p) => String(p.id)));
  const text = batch
    .map((p) => `ID: ${p.id}\nTitle: ${p.title}\nDescription: ${p.description}`)
    .join("\n---\n");
  const prompt = `Role being researched: ${role}
For each posting below return:
- id (copied exactly)
- reason: one short sentence on whether it matches the role or a close variant, and why
- relevant: true if your reason says it matches or is a close variant; false ONLY if it is
  clearly a different job (for example a data engineer for a data analyst search, sales,
  nursing, or AI-training gig work). If unsure, set true.
- skills: up to 12 concrete tools, languages, platforms or techniques it names
  (e.g. SQL, Python, Power BI, Tableau, Excel, Snowflake, ETL).
  Do NOT return job-function words such as analytics, reporting, data science,
  business intelligence or AI. No soft skills.

${text}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = await model.withStructuredOutput(batchSchema).invoke(prompt);

      const items = [];
      const seen = new Set();
      let ignored = 0;
      for (const item of out.postings) {
        const id = String(item.id);
        if (!allowedIds.has(id) || seen.has(id)) {
          ignored++; // invented, mistyped or repeated ID: do not trust it
          continue;
        }
        seen.add(id);
        items.push({ ...item, id });
      }
      if (items.length === 0) throw new Error("no valid posting IDs returned");
      return { items, ignored };
    } catch (err) {
      if (attempt === 2) return null;
      await sleep(1500 * attempt);
    }
  }
  return null;
}

// Step 1: ask the model about relevance and skills, in batches, a few at a time
export async function screenPostings(postings, role) {
  if (postings.length === 0) {
    return { screening: {}, stats: { batches: 0, failedBatches: 0 }, notes: [] };
  }

  const batches = [];
  for (let i = 0; i < postings.length; i += BATCH_SIZE) {
    batches.push(postings.slice(i, i + BATCH_SIZE));
  }

  const results = [];
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const group = batches.slice(i, i + CONCURRENCY);
    const outs = await Promise.all(group.map((b) => extractBatch(b, role)));
    results.push(...outs);
  }

  const screening = {};
  let failedBatches = 0;
  let ignored = 0;
  for (const out of results) {
    if (!out) {
      failedBatches++;
      continue;
    }
    ignored += out.ignored;
    for (const item of out.items) {
      screening[item.id] = { relevant: item.relevant, reason: item.reason, skills: item.skills };
    }
  }

  const notes = [
    `Screened ${postings.length} new postings in ${batches.length} batches (${failedBatches} failed)`,
  ];
  if (ignored > 0) {
    notes.push(`Ignored ${ignored} model result(s) whose IDs were not in the submitted batch`);
  }
  return { screening, stats: { batches: batches.length, failedBatches }, notes };
}

// A posting is relevant if its title contains the role, or if the model did not reject it.
// If nothing could be screened at all, every posting is kept.
export function relevantPostings(postings, screening, role) {
  if (Object.keys(screening).length === 0) return postings;
  const roleLc = String(role).toLowerCase();
  return postings.filter((p) => {
    const titleMatch = !NOT_THE_JOB.test(p.title) && p.title.toLowerCase().includes(roleLc);
    return titleMatch || screening[p.id]?.relevant !== false;
  });
}

function emptyAnalysis(country) {
  const currency = CURRENCY[country] ?? null;
  return {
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
      convertedFromHourly: 0,
      currency,
      period: "year",
      hourlyThreshold: HOURLY_BELOW[currency] ?? null,
    },
    topSkills: [],
  };
}

// Step 2: statistics, computed in code from the postings and the screening results
export function computeAnalysis(postings, screening, role, country, stats) {
  if (postings.length === 0) {
    return {
      analysis: emptyAnalysis(country),
      notes: ["No postings were found, so there was nothing to analyse"],
    };
  }

  const notes = [];
  const relevant = relevantPostings(postings, screening, role);
  const screened = Object.keys(screening).length > 0;

  if (!screened) {
    notes.push("Screening failed for all batches, so every posting was kept and skills are empty");
  }
  notes.push(`Relevant postings: ${relevant.length} of ${postings.length}`);

  const relevantIds = new Set(relevant.map((p) => p.id));
  const dropped = postings.filter((p) => !relevantIds.has(p.id));
  if (dropped.length) {
    const examples = dropped
      .slice(0, 5)
      .map((p) => `${p.title} at ${p.company} (${screening[p.id]?.reason || "no reason"})`)
      .join("; ");
    notes.push(`Dropped as not relevant: ${dropped.length}, e.g. ${examples}`);
  }

  // skills counted once per posting
  const skillCounts = new Map();
  let withSkills = 0;
  for (const p of relevant) {
    const item = screening[p.id];
    if (!item) continue;
    withSkills++;
    const unique = new Set(
      item.skills.map(normalizeSkill).filter((k) => k && !GENERIC_SKILLS.has(k))
    );
    for (const skill of unique) skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
  }

  let topSkills = [];
  if (withSkills === 0) {
    notes.push("No postings had skill data, so skills are empty");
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

  const currency = CURRENCY[country] ?? null;
  const salary = {
    ...salaryStats(relevant, currency),
    currency,
    period: "year",
    hourlyThreshold: HOURLY_BELOW[currency] ?? null,
  };
  if (salary.convertedFromHourly > 0) {
    notes.push(
      `${salary.convertedFromHourly} salary figure(s) looked hourly and were converted to yearly at ${HOURS_PER_YEAR} hours per year`
    );
  }

  const analysis = {
    totalFetched: postings.length,
    relevantPostings: relevant.length,
    batches: stats?.batches ?? 0,
    postingsWithSkills: withSkills,
    failedBatches: stats?.failedBatches ?? 0,
    recency: recencyStats(relevant),
    topEmployers: topEmployers(relevant),
    salary,
    topSkills,
  };
  return { analysis, notes };
}