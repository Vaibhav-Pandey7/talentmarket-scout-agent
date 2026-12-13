import fs from "node:fs";

export function toMarkdown(b, heading) {
  const lines = [];
  lines.push(`# Talent Market Brief: ${heading}`, "");
  lines.push("## Summary", b.summary, "");
  lines.push("## Insights");
  for (const i of b.insights) {
    lines.push(`- **${i.topic}** [${i.confidence} confidence, ${i.postingsBehind} postings]: ${i.finding}`);
  }
  lines.push("", "## Recommendations");
  lines.push(`- **Job title:** ${b.recommendations.jobTitle}`);
  lines.push(`- **Salary band:** ${b.recommendations.salaryBand}`);
  lines.push(`- **Lead the ad with:** ${b.recommendations.topSkills.join(", ") || "n/a"}`);
  lines.push("", "## Hiring outlook");
  lines.push(`**${b.hiringOutlook.label}**: ${b.hiringOutlook.reason}`);
  lines.push("", "## Run notes");
  for (const n of b.runNotes) lines.push(`- ${n}`);
  return lines.join("\n");
}

export function saveBrief(brief, heading) {
  fs.mkdirSync("output", { recursive: true });
  const slug = heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const base = `output/${slug}-${Date.now()}`;
  fs.writeFileSync(`${base}.json`, JSON.stringify(brief, null, 2));
  fs.writeFileSync(`${base}.md`, toMarkdown(brief, heading));
  return { json: `${base}.json`, md: `${base}.md` };
}