# Talent Market Scout Agent

An AI-powered, human-in-the-loop talent market research agent built with **LangGraph**, **LangChain.js**, **Google Gemini**, and the **Adzuna Jobs API**.

The agent turns a hiring request into an evidence-backed talent market brief. It clarifies ambiguous requirements, creates a search plan, retrieves real job postings, analyses the available market data, and generates structured reports in JSON and Markdown.

The brief helps hiring teams understand:

- **Demand:** How many relevant job postings were found?
- **Compensation:** What salary figures are disclosed in the available postings?
- **Skills:** Which technical skills appear most frequently?
- **Hiring outlook:** Does the available evidence suggest a favourable, competitive, or difficult hiring market?

Built as part of the **Joveo AI Enablement Intern technical assessment**.

---

## Table of Contents

- [How It Works](#how-it-works)
- [Key Features](#key-features)
- [Architecture](#architecture)
- [Market Analysis](#market-analysis)
- [Confidence Scoring](#confidence-scoring)
- [Hiring Outlook](#hiring-outlook)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Environment Variables](#environment-variables)
- [Running the Agent](#running-the-agent)
- [Human-in-the-Loop Workflow](#human-in-the-loop-workflow)
- [Output](#output)
- [Failure Handling](#failure-handling)
- [Known Limitations](#known-limitations)
- [Future Improvements](#future-improvements)

---

## How It Works

The agent follows an explicit LangGraph workflow rather than relying on a single LLM prompt.

A user provides a job role and location. The agent checks whether the request is sufficiently clear, creates a search plan, and pauses for human approval before fetching job postings.

If fewer than 30 relevant postings are found, the agent broadens the search and tries again, up to two times. It then analyses the available postings and generates a structured market brief.

### Workflow

```mermaid
flowchart TD
    A([Start]) --> B[Intake Request]
    B --> C[Check Request Clarity]
    C --> D{Clear?}

    D -- No --> E[Ask Clarifying Questions]
    E --> F[Resume With User Answers]
    F --> G[Create Search Plan]

    D -- Yes --> G

    G --> H[Human Review of Search Plan]
    H --> I[Fetch Job Postings]
    I --> J[Deduplicate Results]
    J --> K[Screen Postings]

    K --> L{At Least 30 Relevant?}
    L -- No, retries remaining --> M[Broaden Search]
    M --> I

    L -- Yes --> N[Calculate Market Statistics]
    L -- No, retries exhausted --> N

    N --> O[Generate Structured Brief]
    O --> P[Save JSON and Markdown]
    P --> Q([End])
```

---

## Key Features

### 1. Human-in-the-Loop Interaction

The agent includes two points where a human can intervene.

**Clarification pause**

- Detects vague or ambiguous job roles and locations.
- Generates up to three targeted questions.
- Pauses execution using LangGraph's `interrupt()`.
- Resumes with the user's answers using `Command(resume=...)`.
- Skips clarification when the request is already sufficiently clear.

**Search-plan approval**

- Displays the proposed job titles, location, country, and posting date range.
- Allows the user to approve the plan or request changes.
- Uses Gemini to interpret requested changes and update the plan.
- Supports automatic approval through `AUTO_APPROVE_PLAN`.

### 2. AI-Assisted Search Planning

Gemini creates a structured search plan containing:

- Job title variants.
- Search location.
- Adzuna country code.
- Maximum posting age.
- Target posting count.

The first title represents the original requested role, with spelling corrections where necessary. Additional titles represent closely related roles.

The plan is validated using Zod.

### 3. Real Job Data

The agent uses the Adzuna Jobs API to retrieve actual job postings.

Each posting is normalized into a consistent structure:

- Job ID
- Job title
- Company
- Location
- Salary minimum and maximum
- Salary prediction flag
- Posting creation date
- Description
- Original job URL

Descriptions are truncated to 1,500 characters before analysis to keep model input manageable.

### 4. Search Broadening

The graph checks whether at least 30 relevant postings have been collected.

If the threshold is not reached, the agent can broaden the search up to two times:

- **First attempt:** Widens the location to the surrounding region and adds related job titles.
- **Second attempt:** Can search the whole country and use broader job titles.
- The maximum posting age is doubled during each broadening attempt.

After the retry limit is reached, the agent continues with the available data and records the broader search scope in the brief.

### 5. Duplicate Removal

Results are deduplicated using two checks:

1. Job posting ID.
2. A normalized combination of job title, company, and location.

This prevents overlapping title searches from counting the same posting multiple times.

### 6. Structured Market Brief

The final output contains:

- A short market summary.
- Demand, compensation, and skills insights.
- Confidence labels and supporting posting counts.
- Recommended job title.
- Indicative salary band.
- Skills to highlight in the job advertisement.
- Hiring outlook and its explanation.
- Run notes and assumptions.

The final brief is validated using a Zod schema before being saved.

---

## Architecture

The application is organised around a LangGraph `StateGraph`.

### Graph Nodes

| Node | Responsibility |
|---|---|
| `intake` | Records the initial hiring request. |
| `checkClarity` | Uses Gemini to determine whether clarification is needed. |
| `clarify` | Pauses execution and collects user answers. |
| `plan` | Generates a structured job search plan. |
| `reviewPlan` | Pauses for approval or edits to the search plan. |
| `fetch` | Uses model-generated tool calls to determine search arguments and retrieves postings. |
| `screen` | Analyses postings for relevance and technical skills. |
| `broaden` | Expands the search when fewer than 30 relevant postings are found. |
| `analyze` | Calculates market statistics from the collected data. |
| `writeBrief` | Generates and validates the final market brief. |

### State Management

The graph uses a typed state schema defined with LangGraph's `Annotation.Root`.

| State field | Purpose |
|---|---|
| `request` | Original role, location, and additional details. |
| `needsClarification` | Whether the request needs clarification. |
| `questions` | Questions generated by the clarity-checking step. |
| `answers` | User responses to clarification questions. |
| `searchPlan` | Validated search plan. |
| `postings` | Collected and deduplicated job postings. |
| `retryCount` | Number of search-broadening attempts. |
| `screening` | Relevance decisions, reasons, and extracted skills mapped to posting IDs. |
| `screenStats` | Number of analysis batches and failed batches. |
| `analysis` | Calculated market statistics. |
| `brief` | Final structured market brief. |
| `runNotes` | Execution log and assumptions. |

The `screening` field merges results across search attempts so that previously screened postings do not need to be analysed again.

The `runNotes` field uses an append-only reducer so that notes from different graph nodes are preserved.

### Checkpointing

The graph uses LangGraph's `MemorySaver` checkpointer.

Each CLI run receives a unique `thread_id`. This allows a paused graph execution to resume on the same thread when the user provides clarification answers or approves the search plan.

The current implementation uses in-memory checkpointing. State is not intended to persist across application restarts.

---

## Market Analysis

Postings are divided into batches of **25** before being sent to Gemini for structured extraction.

Batches are processed sequentially, with a concurrency setting of 1. Each batch receives up to two model attempts, with a delay before the second attempt.

If a batch fails both attempts, it is skipped and the remaining batches continue.

The model returns structured results containing:

- Posting ID
- Relevance decision
- Short explanation
- Up to 12 technical skills

Returned posting IDs are checked against the IDs in the submitted batch. Unknown and duplicate IDs are ignored.

### 1. Demand and Volume

The agent calculates:

- Total postings fetched.
- Relevant postings.
- Number of postings dated within the last seven days.
- Median posting age in days.
- Top five employers by posting count.

The relevance classifier identifies postings matching the requested role or a closely related role.

A direct title substring match can be retained as relevant. Otherwise, the model's classification is used. If classification information is unavailable, the current fallback is permissive: postings are not automatically discarded unless explicitly rejected. If no postings could be screened, all postings are retained.

### 2. Compensation

The salary analysis:

- Excludes Adzuna salary values marked as predicted.
- Uses the midpoint when both minimum and maximum salary values are available.
- Uses the available endpoint when only one is provided.
- Calculates the median, 25th percentile, and 75th percentile.
- Calculates the share of postings with disclosed salary information.

Currency is selected using the requested Adzuna country code.

Salary figures are represented as yearly amounts. Values below configured currency-specific thresholds are treated as likely hourly figures and converted to yearly equivalents using 2,080 working hours per year.

This is a heuristic rather than verified pay-period detection. Monthly pay cannot be detected reliably and is not converted. Compensation figures should therefore be treated as indicative.

### 3. Skills

Gemini extracts up to 12 specific technical skills from each posting.

Examples include:

- SQL
- Python
- Excel
- Power BI
- Tableau
- PostgreSQL
- JavaScript
- Node.js
- Snowflake
- ETL

Skills are normalized using aliases before counting.

For example:

| Extracted variants | Normalized skill |
|---|---|
| Postgres | PostgreSQL |
| MS Excel | Excel |
| Microsoft Excel | Excel |
| PowerBI | Power BI |
| Power-BI | Power BI |
| JS | JavaScript |
| NodeJS | Node.js |
| ML | Machine Learning |

Generic job-function terms and soft skills are excluded from the skill analysis.

Each skill is counted **once per posting**, even if it appears multiple times in that posting.

Skill share is calculated against postings that returned skill-analysis data, rather than against every fetched posting.

The top ten skills are retained in the analysis, with the five most frequent included in the final recommendations.

---

## Confidence Scoring

Each insight receives a confidence label based on the number of postings supporting it.

| Confidence | Number of supporting postings |
|---|---:|
| High | 30 or more |
| Medium | 10–29 |
| Low | Fewer than 10 |

The thresholds are implemented in code and applied to the relevant evidence count for each insight.

### Additional Compensation Rules

Compensation confidence also considers salary disclosure:

- If fewer than 10% of postings disclose pay, confidence is Low.
- If fewer than 25% disclose pay, High confidence is capped at Medium.
- If no postings disclose pay, confidence is Low.
- If hourly salary figures were converted to yearly estimates, High confidence is capped at Medium because the conversion is heuristic.

### Broadening Adjustment

When the search has been broadened, High confidence for demand and skills is capped at Medium because the results may include related roles or a wider geographic area.

These labels are directional indicators of evidence strength, not statistical guarantees.

---

## Hiring Outlook

The agent generates one of three hiring outlook labels:

| Outlook | Meaning |
|---|---|
| Favourable | Plenty of talent relative to demand. |
| Competitive | Multiple employers may be pursuing similar talent. |
| Hard to fill | Talent may be scarce or demand may be high. |

Gemini generates the outlook and its explanation using the calculated analysis and insights.

The model is instructed to use only the supplied facts and avoid inventing numbers or employers.

If no relevant postings are found, the brief uses a placeholder outlook label with an explicit explanation that no market conclusion can be drawn. If the model cannot generate the narrative, a fallback summary and outlook are used.

---

## Tech Stack

| Technology | Usage |
|---|---|
| JavaScript (Node.js) | Application runtime |
| LangGraph | Graph workflow, state management, routing, and checkpointing |
| LangChain.js | Model integration, structured output, and tool calling |
| Google Gemini | Clarification, planning, classification, and narrative generation |
| Adzuna API | Real job posting data |
| Zod | Input and structured-output validation |
| Node.js Fetch API | HTTP requests |
| Filesystem | Local API response caching and report generation |

JavaScript was chosen to keep the implementation within the Node.js ecosystem while using the required LangGraph and LangChain frameworks.

---

## Project Structure

```text
talentmarket-scout-agent/
├── src/
│   ├── tests/
│   │   └── testAdzuna.js       # Adzuna API testing file
│   ├── tools/
│   │   └── adzuna.js       # Adzuna API, normalization, caching and pagination
│   ├── analysis.js         # Batched posting analysis and statistics
│   ├── brief.js            # Confidence scoring and brief generation
│   ├── cli.js              # CLI entry point and human interaction
│   ├── graph.js            # LangGraph nodes, edges and routing
│   ├── llm.js              # Gemini model configuration
│   ├── output.js           # JSON and Markdown report generation
│   ├── schemas.js          # Zod output schemas
│   └── state.js            # Typed graph state
├── samples/                # Sample agent runs
├── .env.example
├── .gitignore
├── package-lock.json
├── package.json
└── README.md
```

Generated reports are saved in `output/`, and Adzuna responses are cached locally in `.cache/`. Both directories are excluded from Git.

---

## Getting Started

### Prerequisites

- Node.js 18 or later.
- A Google AI Studio API key.
- An Adzuna API application ID and key.

### Installation

Clone the repository:

```bash
git clone https://github.com/Vaibhav-Pandey7/talentmarket-scout-agent.git
cd talentmarket-scout-agent
```

Install dependencies:

```bash
npm install
```

### Environment Variables

Create a `.env` file in the project root:

```env
GOOGLE_API_KEY=your_google_api_key
ADZUNA_APP_ID=your_adzuna_app_id
ADZUNA_APP_KEY=your_adzuna_app_key

GEMINI_MODEL=gemini-3.1-flash-lite

# Optional: automatically approve the search plan
AUTO_APPROVE_PLAN=false
```

A `.env.example` file is included in the repository with placeholder values.


---

## Running the Agent

Start the CLI:

```bash
npm start
```

The CLI asks for:

```text
Role:
Location:
```

The graph then handles clarification, planning, approval, fetching, analysis, and report generation.

To automatically approve the proposed search plan, set:

```env
AUTO_APPROVE_PLAN=true
```

---

## Human-in-the-Loop Workflow

The agent uses LangGraph's `interrupt()` to pause at two stages.

### Clarification

For an ambiguous request such as:

```text
Role: Engineer
Location: Texas
```

The agent may ask whether the user means software, civil, or mechanical engineering, and whether a particular city or the wider region is intended.

The answers are added to the request details before planning continues.

Clear requests such as:

```text
Role: Data Analyst
Location: Bangalore
```

can skip the clarification pause.

### Search-Plan Review

Before any job fetching begins, the agent displays the proposed plan.

The user can:

- Press Enter to approve.
- Type `yes` or `approve`.
- Request a change to the titles, location, or date range.

Gemini interprets the requested edit and returns an updated structured plan. The graph resumes from the review node before fetching begins.

---

## Output

Each successful run generates two files in the `output/` directory.

### JSON

Contains the structured market brief, including:

- Summary
- Insights
- Confidence labels
- Supporting posting counts
- Recommendations
- Hiring outlook
- Run notes and assumptions

### Markdown

Contains the same information in a readable format suitable for sharing with a hiring team.

Generated filenames use a slug of the requested role and location, together with a timestamp.

---

## Failure Handling

The implementation includes several mechanisms to handle failures and incomplete data.

| Scenario | Current behaviour |
|---|---|
| Ambiguous request | Pauses and asks clarifying questions. |
| Too few relevant postings | Broadens the search up to two times. |
| Duplicate postings | Removes duplicates by ID and title/company/location. |
| Adzuna request failure | Retries network errors, timeouts, rate limits, and server errors. |
| Later pagination failure | Keeps postings already fetched from earlier pages. |
| Analysis batch failure | Makes two model attempts and skips the batch if both fail. |
| Invalid or duplicate posting IDs | Ignores IDs not belonging to the submitted batch and duplicate IDs. |
| Missing salary | Excludes unavailable salary values from salary calculations. |
| Predicted salary | Excludes predicted salary values. |
| No relevant postings | Produces a no-data brief rather than attempting normal market analysis. |
| Narrative generation failure | Uses a fallback summary and outlook. |
| Invalid structured output | Uses Zod validation and model retry paths where implemented. |

---

## Known Limitations

The current implementation focuses on a working end-to-end agent. Some areas would benefit from further work:

1. **Sample size:** Adzuna pagination is capped at four pages of up to 50 postings per searched title. Results are therefore a sample, not a complete count of the labour market.

2. **Salary period:** Salary values are assumed to be annual unless they fall below a configured threshold, in which case they are treated as likely hourly values and converted. This is a heuristic; monthly pay is not reliably detected or converted.

3. **Salary coverage:** Many postings do not disclose salary. Compensation conclusions can therefore have limited supporting evidence.

4. **Relevance classification:** Role relevance depends partly on an LLM classification. The current fallback is permissive when classification data is missing, so some irrelevant postings may remain.

5. **Skill extraction:** Skills are extracted from descriptions truncated to 1,500 characters. Skills appearing later in a description may be missed.

6. **Analysis execution:** Batches are processed sequentially rather than in parallel with LangGraph's `Send` API.

7. **Caching:** Adzuna responses are cached locally to avoid repeated development requests. The cache currently has no expiry or automatic refresh mechanism.

8. **Checkpoint persistence:** `MemorySaver` stores graph checkpoints in memory. A persistent checkpointer would be needed for reliable recovery across application restarts.

9. **Market outlook:** The hiring outlook is an LLM-generated interpretation of the available evidence. It is not a measured supply-versus-demand ratio and should be read alongside the supporting insights.

10. **Search target:** The search plan records a target posting count, while the current fetch-routing decision uses a fixed threshold of 30 relevant postings.

---

## Future Improvements

With additional development time, I would focus on:

- Parallel batch analysis using LangGraph's `Send` API.
- More robust relevance scoring and validation of model-returned posting IDs.
- Better salary-period detection and normalization.
- Expiring cache entries and configurable cache refresh.
- Persistent graph checkpointing.
- A minimal web interface for clarification and plan approval.
- Better market-outlook logic using more explicit evidence about hiring demand and available talent.
- Additional sample runs covering ambiguous requests, low-data markets, and API failures.
- Long-term preference storage using LangGraph Store.
