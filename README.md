<div align="center">

# 💥 CrashTest

### **A crash-test dummy for your Next.js website.**

[![Zero Setup](https://img.shields.io/badge/Setup-Zero%20Config-0EA5E9?style=for-the-badge)](#run-it-in-2-steps)
[![27 Safety Tests](https://img.shields.io/badge/Safety%20Tests-27-FF4F00?style=for-the-badge)](#what-does-it-check)
[![AI Friendly](https://img.shields.io/badge/Works%20With-AI%20Agents-7C3AED?style=for-the-badge)](#let-your-ai-fix-the-bugs-for-you)

<br />

Before car makers sell a new car, they smash a test car into a wall to make sure people stay safe.<br />
**CrashTest** does the same thing for your website.<br />
It starts your app on your computer, pokes it, shakes it, and tries to break it — then gives you a simple score from **0 to 100**.

</div>

---

## What Does It Check?

- 🕵️ **Sneaky Peeking** — Can a stranger open secret admin pages, find your secret keys, or peek at someone else's private stuff?
- ⚡ **Button Mashing** — What happens if 15 people mash the "Buy" button at the exact same instant? Can someone get free stuff?
- 🗑️ **Messy Trash** — What happens if someone sends broken text, a giant file, or closes their tab halfway through?
- 📦 **Crowded Room** — Does your app run out of memory or freeze up when lots of people visit at once?
- 📱 **Tiny Phones & Slow Wi-Fi** — Does your website still work on a small phone screen and super slow internet without turning into a blank white page?

> 🔒 **Safe by default:** CrashTest never prints or saves your real passwords or secret keys.

---

## Run It in 2 Steps

1. Install the test browser once (needs **Node 20+**):

```bash
npx playwright install chromium
```

2. Run CrashTest inside your Next.js app folder:

```bash
npx crashtest run .
```

---

## Your Score (0 to 100)

- 🟢 **`90–100` (`SHIP READY`)** — Good to go! Show it to the world.
- 🟡 **`60–89` (`RISKY`)** — Works, but fix a few bumps first.
- 🔴 **`0–59` (`DO NOT SHIP`)** — Big problems found! Fix them before sharing your link.

---

## 3 Handy Commands

```bash
# Write a simple bug list you can hand to your AI
npx crashtest run . --dossier ./FIX_DOSSIER.md

# See all 27 tests
npx crashtest list

# See all options
npx crashtest run --help
```

---

## Let Your AI Fix the Bugs For You

Using **Claude Code**, **Cursor**, or **Antigravity**? Connect CrashTest once, then tell your AI: *"Run CrashTest and fix anything broken."*

**Claude Code:**

```bash
claude mcp add crashtest -- npx -y crashtest mcp
```

**Cursor** (`.cursor/mcp.json`) or **Antigravity** (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "crashtest": {
      "command": "npx",
      "args": ["-y", "crashtest", "mcp"]
    }
  }
}
```
