# Squad Team

> NomNomCam: Photo Calorie & Macro Tracker

## Coordinator

| Name | Role | Notes |
|------|------|-------|
| Squad | Coordinator | Routes work, enforces handoffs and reviewer gates. |

## Members

| Name | Role | Charter | Status |
|------|------|---------|--------|
| Mise | Platform & Diary Lead | `.squad/agents/mise/charter.md` | ✅ Active |
| Key Lime | Identity & Privacy Engineer | `.squad/agents/key-lime/charter.md` | ✅ Active |
| Garnish | UI/UX Designer | `.squad/agents/garnish/charter.md` | ✅ Active |
| Skillet | Expo Client Engineer | `.squad/agents/skillet/charter.md` | ✅ Active |
| Portion Scout | Local Model Engineer | `.squad/agents/portion-scout/charter.md` | ✅ Active |
| Proof | QA & Release Engineer | `.squad/agents/proof/charter.md` | ✅ Active |

## Built-in Support Agents

| Name | Role | Charter | Status |
|------|------|---------|--------|
| Scribe | Durable Decision Merger | `.squad/agents/scribe/charter.md` | 📋 Silent |
| Ralph | Work Monitor | `.squad/agents/ralph/charter.md` | 🔄 Idle |
| Rai | RAI Reviewer | `.squad/agents/rai/charter.md` | 🛡️ RAI |
| Fact Checker | Verifier | `.squad/agents/fact-checker/charter.md` | 🔍 Verifier |

## Coding Agent

<!-- copilot-auto-assign: false -->

| Name | Role | Charter | Status |
|------|------|---------|--------|
| @copilot | Coding Agent | — | 🤖 Coding Agent |

### Capabilities

**🟢 Good fit — auto-route when enabled:**
- Bug fixes with clear reproduction steps
- Test coverage (adding missing tests, fixing flaky tests)
- Lint/format fixes and code style cleanup
- Dependency updates and version bumps
- Small isolated features with clear specs
- Boilerplate/scaffolding generation
- Documentation fixes and README updates

**🟡 Needs review — route to @copilot but flag for squad member PR review:**
- Medium features with clear specs and acceptance criteria
- Refactoring with existing test coverage
- API endpoint additions following established patterns
- Migration scripts with well-defined schemas

**🔴 Not suitable — route to squad member instead:**
- Architecture decisions and system design
- Multi-system integration requiring coordination
- Ambiguous requirements needing clarification
- Security-critical changes (auth, encryption, access control)
- Performance-critical paths requiring benchmarking
- Changes requiring cross-team discussion

## Project Context

- **Project:** NomNomCam
- **Owner:** Stephen Long
- **Stack:** Expo, React Native Web, TypeScript, Fluent 2, ASP.NET Core on .NET 10, EF Core, SQLite, and Docker. Ollama is for the later local photo and chat milestone.
- **Created:** 2026-12-06

A private, web-first meal diary. Ship manual logging before local photo estimates and chat corrections. A draft, photo, or chat correction never logs a meal without explicit confirmation. Native clients and optional providers follow the web milestones.

**Work is paused.** The roster is approved; no implementation or autonomous work pickup is authorized yet. On explicit approval, Mise leads W0: the runnable web image, three screen shells, API/schema examples, and the rice fixture. W1 and W2 follow the foundation review.
