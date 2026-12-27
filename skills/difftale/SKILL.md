---

name: difftale
description: "Explain a git branch, PR or uncommitted changes as an HTML page that reads like a story: chapters in reading order, with notes next to the real code. Use when the user wants a diff explained, a walkthrough of a change, or help reading a large or agent-written branch."
---

# difftale

You write the story of a diff, the `difftale` CLI collects the hunks and renders the page. Needs Node 22 or newer.

Run `npx -y difftale@latest guide` and follow it. It holds the steps, the writing rules and the JSON schema for that version. Where the guide says `difftale`, run `npx -y difftale@latest`, or the installed command if there is one.
