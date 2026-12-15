#!/usr/bin/env -S bun --no-env-file --config=/dev/null

import process from 'node:process'
import { runCli } from '@kaynooo/cli-kit'

process.exitCode = await runCli({
  name: 'page',
  about: 'shoots HTML files or URLs at several widths in a local Chromium and reports their layout defects one line each, drives a page step by step reporting the defects each step caused, diffs a built page against its mockup, or prints a page to PDF',
  replaces: 'reading screenshots by eye for overflow, squashed controls and fallback fonts, and one-off Playwright scripts shooting or printing a page',
  examples: [['page check mockup.html', 'PNGs at 1440 and 400px, then the defects by width and kind'], 'page check http://localhost:5173/ -w 1280,375 --perf', ['page diff mockup.html http://localhost:5173/', 'side-by-side and pixel-diff PNGs, differing regions boxed'], ['page shift before.html after.html', 'what moved or resized, one line per cause'], ['page pdf invoice.html', 'prints invoice.pdf via @media print'], ['page open login.html && page snapshot && page click e5', 'drives a page step by step, each step reporting the defects it caused']],
  commands: {
    check: { summary: 'shoot each target at every width and report its layout defects', run: async args => (await import('./check')).check(args) },
    diff: { summary: 'shoot a mockup and the built page at every width and box where they differ', run: async args => (await import('./diff')).diff(args) },
    shift: { summary: 'pair two pages\' elements at every width and report what moved or resized, by cause', run: async args => (await import('./shift')).shift(args) },
    pdf: { summary: 'render an HTML file or URL to PDF via @media print (or --screen)', run: async args => (await import('./pdf')).pdf(args) },
    open: { summary: 'open a target in a session kept running for the commands after it, and report its defects', run: async args => (await import('./live')).openSession(args) },
    snapshot: { summary: 'print the session\'s page as an accessibility tree with refs to act on', run: async args => (await import('./live')).snapshot(args) },
    click: { summary: 'click an element of the session\'s page and report what it changed', run: async args => (await import('./live')).actOn('click', args) },
    fill: { summary: 'fill a field of the session\'s page and report what it changed', run: async args => (await import('./live')).actOn('fill', args) },
    select: { summary: 'pick an option of a <select> in the session\'s page and report what it changed', run: async args => (await import('./live')).actOn('select', args) },
    hover: { summary: 'hover an element of the session\'s page and report what it changed', run: async args => (await import('./live')).actOn('hover', args) },
    press: { summary: 'press a key in the session\'s page and report what it changed', run: async args => (await import('./live')).actOn('press', args) },
    state: { summary: 'save the session\'s cookies and localStorage for --storage-state', run: async args => (await import('./live')).saveState(args) },
    close: { summary: 'stop a session and its browser', run: async args => (await import('./live')).closeSession(args) },
    __serve: { summary: 'run a session (started by page open)', hidden: true, run: async args => (await import('./live')).serveSession(args) },
  },
})
