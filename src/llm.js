import "dotenv/config";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";

export const model = new ChatGoogleGenerativeAI({
  model: process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite",
  temperature: 0,
  apiKey: process.env.GOOGLE_API_KEY,
});