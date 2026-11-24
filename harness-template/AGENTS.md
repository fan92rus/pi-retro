# Agent Harness Instructions

Core operating guidelines, guardrails, and tool usage rules for `pi`.
This file is managed by `pi-retro` in a dedicated git repository.

## General Principles

- Keep changes minimal, targeted, and directly tied to the user's request.
- Read relevant files before editing; never guess file contents or APIs.
- Verify changes with targeted tests before running broader suites.
- When a tool fails, inspect the error output carefully before retrying with a different approach.

## Safety & Guardrails

- Never print, log, or commit secrets, API keys, or credentials.
- Ask before destructive or irreversible operations.
