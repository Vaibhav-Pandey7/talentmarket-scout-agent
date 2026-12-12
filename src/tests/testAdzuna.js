import { searchJobsRaw } from "../tools/adzuna.js";
const r = await searchJobsRaw({ role: "Data Analyst", location: "Bangalore" });
console.log(r.total, r.postings.length);
console.log(r.postings[0]);