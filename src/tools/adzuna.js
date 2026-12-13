import "dotenv/config";
import fs from "node:fs";
import crypto from "node:crypto";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const BASE_URL = "https://api.adzuna.com/v1/api/jobs";
const CACHE_DIR = ".cache";

const searchSchema = z.object({
  role: z.string().describe("Job title to search for, e.g. 'Data Analyst'"),
  location: z.string().describe("City or region, e.g. 'Bangalore'"),
  country: z.string().default("in").describe("Adzuna country code: in, us, gb"),
  maxDaysOld: z.number().default(30).describe("Only postings newer than this"),
  page: z.number().default(1).describe("Result page, starting at 1"),
});

async function fetchWithRetry(url, tries = 3) {
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === tries) {
        throw new Error(`Adzuna error ${res.status}`);
      }
    } catch (err) {
      if (attempt === tries) throw err;
    }
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
}

function normalize(job) {
  return {
    id: String(job.id),
    title: job.title,
    company: job.company?.display_name ?? "Unknown",
    location: job.location?.display_name ?? "",
    salaryMin: job.salary_min ?? null,
    salaryMax: job.salary_max ?? null,
    salaryPredicted: String(job.salary_is_predicted) === "1",
    created: job.created,
    description: (job.description ?? "").slice(0, 1500),
    url: job.redirect_url,
  };
}

export async function searchJobsRaw({ role, location, country = "in", maxDaysOld = 30, page = 1 }) {
  const params = new URLSearchParams({
    app_id: process.env.ADZUNA_APP_ID,
    app_key: process.env.ADZUNA_APP_KEY,
    what: role,
    where: location,
    results_per_page: "50",
    max_days_old: String(maxDaysOld),
    "content-type": "application/json",
  });
  if (!location) params.delete("where");
  const url = `${BASE_URL}/${country}/search/${page}?${params}`;

  // dev cache: same search = no new API call
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const key = crypto.createHash("md5").update(url).digest("hex");
  const cachePath = `${CACHE_DIR}/${key}.json`;
  if (fs.existsSync(cachePath)) {
    return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  }

  const data = await fetchWithRetry(url);
  const out = { total: data.count ?? 0, postings: (data.results ?? []).map(normalize) };
  fs.writeFileSync(cachePath, JSON.stringify(out));
  return out;
}
const MAX_PAGES = 4; // 4 pages x 50 = up to 200 postings per search

export async function searchJobsPaged(args, maxPages = MAX_PAGES) {
  const all = [];
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    try {
      const r = await searchJobsRaw({ ...args, page });
      total = r.total;
      all.push(...r.postings);
      if (r.postings.length === 0 || all.length >= total) break;
    } catch (err) {
      if (page === 1) throw err; // first page failing is a real failure
      break; // later pages failing: keep what we have
    }
  }
  return { total, postings: all };
}
// The LangChain tool the model sees and can call
export const searchJobsTool = tool(
  async (args) => {
    const { total, postings } = await searchJobsRaw(args);
    return JSON.stringify({ total, returned: postings.length });
  },
  {
    name: "search_jobs",
    description: "Search real job postings by role and location",
    schema: searchSchema,
  }
);