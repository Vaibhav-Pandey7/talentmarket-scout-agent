import { z } from "zod";

const Confidence = z.enum(["High", "Medium", "Low"]);
const Outlook = z.enum(["Favourable", "Competitive", "Hard to fill"]);

// what we ask the LLM to write
export const llmBriefSchema = z.object({
  summary: z.string().describe("2-3 sentences on the market for this role and location"),
  recommendedTitle: z.string().describe("Best job title to use in the job ad"),
  outlook: Outlook.describe("Favourable, Competitive or Hard to fill"),
  outlookReason: z.string().describe("One line reason for the outlook"),
});

// the final brief (what we validate and save)
export const briefSchema = z.object({
  summary: z.string(),
  insights: z.array(
    z.object({
      topic: z.string(),
      finding: z.string(),
      confidence: Confidence,
      postingsBehind: z.number(),
    })
  ),
  recommendations: z.object({
    jobTitle: z.string(),
    salaryBand: z.string(),
    topSkills: z.array(z.string()),
  }),
  hiringOutlook: z.object({ label: Outlook, reason: z.string() }),
  runNotes: z.array(z.string()),
});