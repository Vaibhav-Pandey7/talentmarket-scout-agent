import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { Command } from "@langchain/langgraph";
import { graph } from "./graph.js";
import { saveBrief } from "./output.js";

const rl = readline.createInterface({ input, output });
const role = await rl.question("Role: ");
const location = await rl.question("Location: ");

const config = { configurable: { thread_id: `run-${Date.now()}` } };
let result = await graph.invoke({ request: { role, location, details: "" } }, config);

const APPROVE_WORDS = ["", "ok", "okay", "yes", "y", "approve","approved"];

while (result.__interrupt__?.length) {
  const payload = result.__interrupt__[0].value;
  let resume;

  if (payload.kind === "review_plan") {
    const p = payload.plan;
    console.log("\nSEARCH PLAN (before any jobs are fetched):");
    console.log(`- Titles: ${p.titles.join(", ")}`);
    console.log(`- Location: ${p.location}`);
    console.log(`- Country: ${p.country}`);
    console.log(`- Posted within: ${p.maxDaysOld} days`);
    const reply = (
      await rl.question("Press Enter to approve, or type a change (e.g. 'remove the last title, last 60 days'): ")
    ).trim();
    resume = { approve: APPROVE_WORDS.includes(reply.toLowerCase()), instruction: reply };
  } else {
    const answers = [];
    for (const q of payload.questions) answers.push(await rl.question(q + " "));
    resume = answers;
  }

  result = await graph.invoke(new Command({ resume }), config);
}

console.log("\nBRIEF:", JSON.stringify(result.brief, null, 2));
const files = saveBrief(result.brief, `${result.searchPlan.titles[0]} in ${result.searchPlan.requestedLocation}`);
console.log(`\nSaved: ${files.json} and ${files.md}`);
rl.close();