# Contributing to `mgifford/vital-core`

Welcome! Thank you for your interest in contributing to **`mgifford/vital-core`**, a web quality scanner and longitudinal reporting toolkit built for public-interest and government websites. It supports scheduled scanning pipelines, static HTML and versioned JSON (`/api/v1/`) report generation, PDF audits, and a local Model Context Protocol (MCP) server to help teams track accessibility, performance, findability, trustworthiness, and sustainability over time.

Whether you want to refine scanning and aggregation logic, improve static HTML reports and charts, strengthen MCP server safeguards, add tests, update documentation, or report an issue, we are glad you are here. Inspired by [The Good Docs Project](https://gitlab.com/tgdp/templates/-/blob/main/CONTRIBUTING.md), this guide is designed to make contributing clear, welcoming, and practical.

## Welcoming Contributors with Disabilities

People with disabilities bring essential lived experience, accessibility expertise, and real-world testing insight to public-interest web quality tools. We warmly welcome contributors who use screen readers (such as NVDA, JAWS, VoiceOver, Orca, or TalkBack), browser zoom or screen magnifiers, voice input, switch devices, keyboard-only navigation, or custom display and assistive workflows.

* **Use Your Preferred Tools and Workflows:** Work in the editor, shell, browser, or assistive technology setup that works best for you—including keyboard-first workflows, screen readers, voice dictation, or GitHub's web interface. You never need to disclose a disability to participate or request an accommodation.
* **Report Barriers and Access Needs:** If any script, setup step, workflow, generated report, or documentation page creates an accessibility barrier for you, please let us know so we can fix it and make the project better for everyone.
* **Model Strong Accessibility in Project Outputs:** Because `mgifford/vital-core` highlights that automated checks only detect a fraction of real-world accessibility barriers, our HTML reports, charts, static SVG and data-table fallbacks, interactive enhancements, and documentation should uphold strong accessibility—supporting keyboard operation, visible focus indicators, sufficient contrast, zoom support, non-color-only status indicators, and `prefers-reduced-motion`.

## Table of Contents

1. [How to Set Up the Development Environment](#how-to-set-up-the-development-environment)
2. [Coding Standards and Style Guidelines](#coding-standards-and-style-guidelines)
3. [How to Report Bugs and Request Features](#how-to-report-bugs-and-request-features)
4. [How to Submit Changes (Pull Request Process)](#how-to-submit-changes-pull-request-process)
5. [Testing Requirements](#testing-requirements)
6. [Code Review Process](#code-review-process)
7. [Community Guidelines and Communication Channels](#community-guidelines-and-communication-channels)

## How to Set Up the Development Environment

`mgifford/vital-core` is a Node.js/JavaScript project with GitHub Actions workflows (`.github/workflows/`), configuration files (`config/`), core scanning, normalization, and reporting modules (`src/`), report templates/assets, and a local stdio MCP server (`mcp/`). Note that live deployments typically pair a code repository with a data repository for scan outputs, while local development lets you run scripts, diagnostics, MCP tools, and tests directly.

### Prerequisites

* A [GitHub](https://github.com/) account.
* [Git](https://git-scm.com/) installed locally.
* **Node.js** (check `package.json` or `.github/workflows/` for the supported Node version; LTS or current supported release as specified) and `npm`.
* A web browser, text editor, and terminal, along with any assistive technologies or display settings you use.

### Setup Steps

1. **Fork the repository** at `https://github.com/mgifford/vital-core` on GitHub.

2. **Clone your fork** locally and add `upstream`:

   ```bash
   git clone https://github.com/<your-username>/vital-core.git
   cd vital-core
   git remote add upstream https://github.com/mgifford/vital-core.git
   git fetch upstream
   ```

3. **Create a branch** from your updated `main` branch:

   ```bash
   git checkout -b feat/your-change-name
   ```

4. **Install dependencies:**

   ```bash
   npm install
   ```

5. **Explore scripts and configuration:** Check `package.json`, `README.md`, `MCP.md`, and `config/` to see available commands (such as test runners, linters, report generators, or `npm run diagnose --`). If testing the local MCP server (`node mcp/server.js` or `npx vital-mcp`), point it at a `.vital.yml` configuration (or set `VITAL_MCP_CONFIG`) and keep optional local repository reading (`permissions.read_repository`) disabled unless specifically testing that capability.

## Coding Standards and Style Guidelines

### Architecture, Data Integrity, and Security

* **Protect Core Normalization and Weekly Contracts:** Keep canonical URL normalization (such as in `src/lib/urls.js`), ISO-week grouping, and versioned `/api/v1/` JSON structures consistent so longitudinal trend tracking and historical comparisons remain reliable.
* **Report Evidence Honestly:** Clearly separate observed/automated results, missing or unavailable data, unverified heuristics, and manual/assistive-technology review. Do not present automated scores or heuristic detections as guarantees of accessibility conformance.
* **Maintain MCP and Security Guardrails:** Keep transport wiring separate from domain tools in `mcp/`. Preserve host allowlists, timeouts, response-size caps, symlink-safe path checks, inert remote data handling, and literal search matching—never weaken security controls or execute untrusted inputs.
* **Follow Project Conventions and Keep Changes Scoped:** Match existing code style, naming, and module structure in `src/` and `mcp/`. Keep each pull request focused on its specific goal rather than mixing unrelated refactors or unintended deployment/fleet edits.

### Accessibility, Documentation, and AI-Assisted Work

* **Design Accessible Reports and Progressive Enhancements:** Ensure generated HTML reports, tables, headings, links, and charts remain readable and functional without JavaScript (including static SVG and data-table fallbacks) while enhancing cleanly with keyboard- and screen-reader-accessible controls. Never rely on color alone to convey meaning or change deltas.
* **Write Clear, Inclusive Documentation:** Use plain language, logical headings, descriptive link text (avoiding vague labels like "click here"), and accurate terminology in `README.md`, `MCP.md`, and code comments.
* **Audit AI-Generated Contributions:** If you use AI coding assistants or MCP tools while preparing changes, carefully review all generated code, tests, and documentation for correctness, edge cases, security boundaries, accessibility, and clarity before opening a PR.

## How to Report Bugs and Request Features

Clear, well-structured issues help maintainers reproduce problems and evaluate ideas across scanners, weekly aggregation, static HTML/JSON reports, PDF audits, and MCP tools.

### Before Opening an Issue

* **Search existing issues** and check `README.md`, `MCP.md`, and `config/` to see if the issue or proposal already exists.
* **Use issue templates** in `.github/ISSUE_TEMPLATE/` if the repository provides them.

### Reporting a Bug

Please include:

* **Clear title:** Summarize what failed or behaved unexpectedly (such as URL normalization, weekly aggregation, static report rendering, PDF auditing, or MCP tool behavior).
* **Steps to reproduce:** List the exact command, configuration/target shape, sample input, or sequence of actions needed to reproduce the bug.
* **Expected vs. actual behavior:** Describe what you expected and what actually happened, including relevant error messages, stack traces, or output snippets.
* **Environment details:** Share your OS, Node.js version, browser and zoom level (if UI/report-related), assistive technology (if applicable), and commit hash or branch. Never include secrets, tokens, or sensitive credentials.

### Requesting a Feature or Enhancement

Please include:

* **Use case and audience:** Explain who benefits (such as site maintainers, accessibility specialists, program leads, or developers) and what problem it solves.
* **Proposed behavior:** Describe the desired functionality, configuration setting, report section, API field, or workflow change.
* **Trade-offs and accessibility considerations:** Note any performance, storage, security, or accessibility implications—especially how information is presented or navigated without overwhelming users.

## How to Submit Changes (Pull Request Process)

1. **Keep PRs focused:** Limit each pull request to one clear feature, fix, test update, or documentation improvement.
2. **Write clear commit messages:** Use concise, informative commit messages that explain the reason for the change.
   Name feature branches `feat/…` and fix branches `fix/…` when you can: the
   monthly release workflow uses those prefixes (and the `enhancement` / `bug`
   labels) to choose the semantic-version bump. See
   [RELEASING.md](RELEASING.md) for the release process.
3. **Sync with `upstream/main`:** Before submitting or updating a PR, sync your branch with `upstream/main`:

   ```bash
   git fetch upstream
   git rebase upstream/main
   ```

   *(If you merge `upstream/main` instead, keep your branch history and diff easy to review.)*

4. **Open a Pull Request** against `mgifford/vital-core`:
   * Explain **what** changed, **why** it matters, and any edge cases, limitations, or configuration notes.
   * Link related issues using keywords like `Closes #123` or `Related to #100`.
   * Summarize the automated and manual/accessibility tests you ran.
   * Respond to review comments constructively and push follow-up commits to your branch.

## Testing Requirements

Testing helps safeguard historical weekly comparisons, report generation, MCP security guards, and user accessibility:

* **Run automated checks:** Run the project's test suite and any lint, formatting, or validation scripts defined in `package.json` and `.github/workflows/` (for example, `npm test`). Add or update unit and integration tests whenever you modify logic, URL/data handling, report generation, or MCP tools.
* **Test edge cases and failure modes:** Check empty or malformed inputs, redirects, missing files/data, week/timezone boundaries, and—for MCP changes—host allowlists, size/timeout limits, and path/symlink guards.
* **Check rendered reports and accessibility:** When modifying HTML reports, charts, or UI styles, inspect output at standard and 200% browser zoom, test keyboard navigation and focus visibility, verify non-color-only status indicators, and test with a screen reader (such as NVDA, JAWS, VoiceOver, or Orca) where applicable.

## Code Review Process

Code reviews in `mgifford/vital-core` are collaborative, respectful, and focused on correctness, clarity, and accessibility.

* **Review criteria:** Reviewers check logic and edge cases, preservation of data/URL/API contracts, security boundary safety, clear documentation, test coverage, and WCAG 2.2 AA accessibility in web outputs.
* **Timelines and follow-ups:** Because maintainers and contributors juggle multiple commitments, reviews may take a few days or longer. Feel free to leave a polite nudge if a PR has been waiting.
* **Merging:** Ask questions if any feedback is unclear, push follow-up commits to address comments, and once required checks pass and reviewers approve, a maintainer will merge the PR.

## Community Guidelines and Communication Channels

* **Code of Conduct:** Everyone participating in `mgifford/vital-core` is expected to help maintain a welcoming, respectful, harassment-free environment free from discrimination or ableism. Please follow the project's Code of Conduct (or community standards such as the [Contributor Covenant](https://www.contributor-covenant.org/)) in all project spaces and when representing the project.
* **Where to Connect:**
  * **GitHub Issues:** Best for bug reports, feature requests, accessibility barriers, and tracked tasks.
  * **GitHub Pull Requests:** Best for code or documentation submissions and implementation discussions.
  * **GitHub Discussions & Repository Docs:** Check `mgifford/vital-core` for discussions, documentation (`README.md`, `MCP.md`), and project updates.

Thank you for contributing to `mgifford/vital-core` and helping build more transparent, accessible, and sustainable websites for the public!
