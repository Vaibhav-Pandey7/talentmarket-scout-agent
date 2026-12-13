import { model } from "./llm.js";
import { llmBriefSchema, briefSchema } from "./schemas.js";

// confidence thresholds
export const CONFIDENCE = { high: 30, medium: 10 };

export function confidenceFor(n) {
  if (n >= CONFIDENCE.high) return "High";
  if (n >= CONFIDENCE.medium) return "Medium";
  return "Low";
}

const SYMBOL = {
  INR: "₹",
  USD: "$",
  GBP: "£",
  EUR: "€",
  CAD: "CA$",
  AUD: "A$",
  SGD: "S$",
};

function money(n, currency) {
  if (n == null) return "n/a";
  const locale = currency === "INR" ? "en-IN" : "en-US";
  const prefix = SYMBOL[currency] ?? (currency ? `${currency} ` : "");
  return `${prefix}${n.toLocaleString(locale)}`;
}

function percent(x) {
  return `${Math.round(x * 100)}%`;
}

function buildInsights(a, broadened) {
  const cap = (c) => (broadened && c === "High" ? "Medium" : c);
  const insights = [];

  // demand
  const employers =
    a.topEmployers.map((e) => `${e.name} (${e.count})`).join(", ") || "none identified";
  insights.push({
    topic: "Demand and volume",
    finding: `${a.relevantPostings} relevant postings (${a.totalFetched} fetched). ${a.recency.last7Days} were posted in the last 7 days, and the median posting is ${a.recency.medianAgeDays ?? "n/a"} days old. Top employers: ${employers}.`,
    confidence: cap(confidenceFor(a.relevantPostings)),
    postingsBehind: a.relevantPostings,
  });

  // compensation
  const s = a.salary;
  if (s.disclosedCount === 0) {
    insights.push({
      topic: "Compensation",
      finding: "No posting disclosed pay, so no salary range can be given.",
      confidence: "Low",
      postingsBehind: 0,
    });
  } else {
    let conf = confidenceFor(s.disclosedCount);
    if (s.disclosureShare < 0.1) conf = "Low"; // pay shown in under 10% of postings
    else if (s.disclosureShare < 0.25 && conf === "High") conf = "Medium";
    // converting hourly pay is a guess, so never call that evidence High
    if (s.convertedFromHourly > 0 && conf === "High") conf = "Medium";

    const converted =
      s.convertedFromHourly > 0
        ? ` ${s.convertedFromHourly} of these looked hourly and were converted to yearly.`
        : "";
    insights.push({
      topic: "Compensation",
      finding: `Median ${money(s.median, s.currency)} per ${s.period}; middle 50% between ${money(s.p25, s.currency)} and ${money(s.p75, s.currency)}. Only ${percent(s.disclosureShare)} of postings disclosed pay (${s.disclosedCount} postings).${converted}`,
      confidence: conf,
      postingsBehind: s.disclosedCount,
    });
  }

  // skills
  if (a.topSkills.length === 0) {
    insights.push({
      topic: "Skills",
      finding: "No skills could be extracted from the postings.",
      confidence: "Low",
      postingsBehind: 0,
    });
  } else {
    const list = a.topSkills
      .slice(0, 5)
      .map((k) => `${k.skill} (${percent(k.share)})`)
      .join(", ");
    insights.push({
      topic: "Skills",
      finding: `Most requested skills, counted once per posting: ${list}.`,
      confidence: cap(confidenceFor(a.postingsWithSkills)),
      postingsBehind: a.postingsWithSkills,
    });
  }
  return insights;
}

function salaryBand(s) {
  if (s.p25 == null || s.p75 == null)
    return "Not enough disclosed salary data to suggest a band";
  return `${money(s.p25, s.currency)} to ${money(s.p75, s.currency)} per ${s.period} (middle 50% of only ${s.disclosedCount} postings that disclosed pay, treat as indicative)`;
}

// the one place that states how salary periods were handled
function salaryAssumption(s) {
  let text =
    "Salaries exclude Adzuna's predicted values and are assumed to be yearly amounts, which is how Adzuna normally reports them.";
  if (s.currency && s.hourlyThreshold) {
    text += ` Figures below ${money(s.hourlyThreshold, s.currency)} look hourly and are converted to yearly at 2,080 hours per year (${s.convertedFromHourly} posting(s) converted).`;
  } else {
    text += " The currency is unknown, so the pay period was not checked.";
  }
  text += " Monthly pay cannot be detected reliably, so it is not converted.";
  return text;
}

async function writeNarrative(role, location, analysis, insights, scopeNote) {
  const prompt = `You are writing part of a talent market brief for a hiring manager.
Role: ${role}
Location: ${location}
${scopeNote}

Use ONLY the facts below. Do not invent numbers or employers.
If the evidence is thin or comes from related roles, say so plainly in the summary.

Facts: ${JSON.stringify({ analysis, insights })}

Write:
- summary: 2-3 sentences on the market for this role and location
- recommendedTitle: the best job title to use in the ad
- outlook: Favourable (plenty of talent relative to demand), Competitive (many employers chasing the same profile) or Hard to fill (scarce talent or high demand)
- outlookReason: one line giving the reason`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await model.withStructuredOutput(llmBriefSchema).invoke(prompt);
    } catch (err) {
      if (attempt === 2) return null;
    }
  }
  return null;
}

export async function buildBrief(state) {
  const { analysis, searchPlan, retryCount } = state;
  const role = searchPlan.titles[0];
  const location = searchPlan.requestedLocation ?? searchPlan.location;
  const broadened = retryCount > 0;
  const scopeNote = broadened
    ? `The original search for "${role}" in ${location} found too few relevant postings, so it was broadened to location "${searchPlan.location || "whole country"}" and titles ${JSON.stringify(searchPlan.titles)}. The postings are related roles, not exact matches.`
    : "";

  const insights = buildInsights(analysis, broadened);
  const noData = analysis.relevantPostings === 0;
  const failedSearches = state.runNotes.filter((x) => x.startsWith("Search failed")).length;
  const apiFailed = noData && failedSearches > 0;
  const narrative = noData ? null : await writeNarrative(role, location, analysis, insights, scopeNote);

  const assumptions = [];
  if (retryCount > 0)
    assumptions.push(`Search was broadened ${retryCount} time(s) because too few relevant postings were found.`);
  if (broadened) assumptions.push(scopeNote);
  if (failedSearches > 0)
    assumptions.push(`${failedSearches} search call(s) to Adzuna failed with errors, see the run notes above.`);
  if (analysis.relevantPostings < CONFIDENCE.medium)
    assumptions.push(`Only ${analysis.relevantPostings} relevant postings were found, so findings are thin.`);
  if (analysis.failedBatches > 0)
    assumptions.push(`${analysis.failedBatches} analysis batch(es) failed and were skipped.`);
  assumptions.push(salaryAssumption(analysis.salary));
  assumptions.push(
    "Postings are a capped sample (up to 200 per title searched), not the full market, so volume figures understate the real number of openings."
  );
  if (!noData && !narrative)
    assumptions.push("The model could not write the summary and outlook, so a default was used.");

  const n = apiFailed
    ? {
        summary: `The job data could not be retrieved: all ${failedSearches} searches for ${role} in ${location} failed with API errors (for example an invalid key or a rate limit). This says nothing about the market itself, so please check the API settings and run again.`,
        recommendedTitle: role,
        outlook: "Hard to fill",
        outlookReason: "Placeholder label only: no data was retrieved, so no outlook can be given.",
      }
    : noData
      ? {
          summary: `No relevant postings for ${role} in ${location} were found in Adzuna after ${retryCount} broadened searches, so no market conclusions can be drawn. The role may be niche, or poorly covered by Adzuna.`,
          recommendedTitle: role,
          outlook: "Hard to fill",
          outlookReason:
            "Default label: no postings were found, so this is a cautious assumption, not evidence of scarcity.",
        }
      : (narrative ?? {
          summary: `Found ${analysis.relevantPostings} relevant postings for ${role} in ${location}.`,
          recommendedTitle: role,
          outlook: "Competitive",
          outlookReason: "Default used because the model could not produce an outlook.",
        });

  return briefSchema.parse({
    summary:
      broadened && !noData
        ? `No close matches were found for ${role} in ${location}, so this brief covers related roles in "${searchPlan.location || "all of the country"}". ${n.summary}`
        : n.summary,
    insights,
    recommendations: {
      jobTitle: n.recommendedTitle,
      salaryBand: salaryBand(analysis.salary),
      topSkills: analysis.topSkills.slice(0, 5).map((k) => k.skill),
    },
    hiringOutlook: { label: n.outlook, reason: n.outlookReason },
    runNotes: [...state.runNotes, ...assumptions],
  });
}