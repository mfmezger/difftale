---

name: difftale
description: "Explain a git branch, PR or uncommitted changes as an HTML page that reads like a story: chapters in reading order, with notes next to the real code. Use when the user wants a diff explained, a walkthrough of a change, or help reading a large or agent-written branch."
---

# difftale

You write the story of a diff, the `difftale` CLI collects the hunks and renders the page. Needs Node 22 or newer.

Run `difftale guide` and follow it. It holds the steps, the writing rules and the JSON schema for the installed version.

If the command is missing, stop and point the user to the installation in https://github.com/mfmezger/difftale. Do not fetch it with npx: the package is not published yet.
