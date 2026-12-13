import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { Command } from "@langchain/langgraph";
import { graph } from "./graph.js";

const rl = readline.createInterface({ input, output });
const role = await rl.question("Role: ");
const location = await rl.question("Location: ");

const config = { configurable: { thread_id: `run-${Date.now()}` } };
let result = await graph.invoke({ request: { role, location, details: "" } }, config);

while (result.__interrupt__?.length) {
  const { questions } = result.__interrupt__[0].value;
  const answers = [];
  for (const q of questions) answers.push(await rl.question(q + " "));
  result = await graph.invoke(new Command({ resume: answers }), config);
}

console.log("\nBRIEF:", JSON.stringify(result.brief, null, 2));
console.log("\nRUN NOTES:\n- " + result.runNotes.join("\n- "));
rl.close();