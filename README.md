# difftale

Turn a git diff into a review page that reads like a story: chapters in reading order, the reason for each change, and short notes next to the real code.

Your coding agent writes the story. The CLI collects the diff, checks the story against it and renders one self-contained HTML file. The CLI runs locally, without keys or network access.

## Use it with your agent

```bash
npx skills add mfmezger/difftale
```

Then ask your agent to explain a branch, a pull request or your uncommitted changes with difftale.

## Use the CLI

Run it with `npx difftale`, or install it with `npm install -g difftale`.

```bash
difftale collect origin/main            # prints the path of bundle.json
difftale show bundle.json               # prints an overview; add ids or files for the code
difftale guide                          # how to write story.json
difftale render bundle.json story.json  # prints the path of the page
```

It needs Node 22 and git 2.41 or newer. `difftale --help` lists all options.

On the page, click a line number to comment, then "Copy as prompt" to hand your comments back to the agent. Comments and "Reviewed" ticks stay in your browser. The copied prompt also asks for a new page with `collect --since`, which shows only what changed since your review.

The design is in [SPEC.md](SPEC.md).

The CLI sends nothing anywhere, but your agent reads the diff and the commit messages, so they reach its model provider. Use `--exclude` for files that must not. It does not filter commit messages: do not use difftale on a branch whose messages contain secrets.

## Development

```bash
npm install
npm run check  # types, lint, build, tests
```

## License

[MIT](LICENSE). The embedded font JetBrains Mono is under the [SIL Open Font License](assets/fonts/jetbrains-mono.LICENSE.txt).
