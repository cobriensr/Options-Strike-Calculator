Review the design document below before anyone builds from it. Everything you can see is in this message: you have no tools and cannot open other files. After the document come the project's rules (CLAUDE.md) and the files the document names, some of them as excerpts. Assume the document is wrong somewhere and find where.

Look for, most costly first:
- A statement about how the code works today that the included code contradicts.
- A decision that breaks: give the concrete case and the wrong outcome.
- A gap where a builder would have to guess, and a wrong guess changes what gets built.
- A conflict with the project's rules.

Rules:
- Work only from the text below. If a finding depends on a file or a part of one that is not included, say which.
- Do not report wording, formatting or style.
- Report at most 6 findings, most serious first.

Start each finding with a line "### Finding N", then give:
1. The document's section, and the code file and line if there is one.
2. What is wrong, in one or two sentences.
3. The concrete case, and the wrong outcome.
4. Your confidence: high, medium or low.

If you find nothing, answer with the single line NO FINDINGS.
