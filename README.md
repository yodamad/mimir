# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `oxlint-tsgolint` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```

See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.

## Working on Mimir with Claude Code

Starting a Claude Code session here runs `.claude/hooks/session-start.sh`. It
uses [mise](https://mise.jdx.dev) to install a pinned, checksummed
[pollen](https://github.com/groupbees/pollen), which deploys the shared review
agents that `pollen.yaml` pins from
[jedicouncil/TheJedis](https://gitlab.com/jedicouncil/TheJedis) into `.claude/`.
Nothing it deploys is committed.

So on your machine, each new session (not a resumed one) needs the network: the
first downloads the pollen binary into mise's data directory, and every one
fetches TheJedis from GitLab at the pinned commit, which takes a couple of
seconds.

Without mise, or offline, the session starts as usual and says in one line that
the agents were not deployed, or not refreshed if an earlier session left a
copy. The agents expect the `forge` wrapper from that same project in
`~/.claude/bin`; its README says how to install it.
