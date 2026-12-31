Review the change below. Everything you can see is in this message: you have no tools and cannot open other files. Look for bugs the change introduces: wrong results, lost or false data, bad failure handling, and edge cases of time, order, missing data or restarts.

Cases that have broken this repo before:
- The clock: pre-open, the close, after midnight ET, a half day, a holiday, the Monday after a weekend, the UTC/ET/CT gap.
- Data: an empty, partial or replayed table; a NULL column; a duplicate row.
- Delivery: a stale cache, a retry, two open tabs, a failed upstream call.
- Access: a public visitor, a guest key or the owner.

Rules:
- Work only from the text below. If a finding depends on code that is not included, say which file.
- Read the code around the change, not only the diff.
- Do not report style, naming, missing docs or missing tests.
- Report at most 6 findings, most serious first.

Start each finding with a line "### Finding N". Under it, write these four parts in this order. Each is its own paragraph and starts with its label exactly as written here:

**Where:** the file and line.

**Problem:** what is wrong, in one or two sentences. If it depends on code that is not included, say so here.

**Example:** a concrete input or sequence of events, and the wrong result it produces.

**Confidence:** high, medium or low, and nothing else.

If you find nothing, answer with the single line NO FINDINGS.
