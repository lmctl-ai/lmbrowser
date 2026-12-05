# Driving the user's own Chrome (LM Bridge) - guide for an AI agent

Get the tool: `lmb` is one python3 file with no dependencies (`packages/lmb/lmb` in github.com/lmctlhq/lmbrowser). Copy it to `~/.local/bin/lmb` and `chmod +x` it. It needs `lmctl login` on this machine, as the same lmctl.ai account the browser's control page is signed in to.

The user runs Chrome with the LM Bridge extension and keeps https://lmctl.ai/browser open in a tab. Your tool is `lmb` (python3, stdlib only, no node needed): it sends commands through https://lmctl.ai to that Chrome. The pages are loaded by the user's browser, so the user's own sign-ins and cookies apply, and the site sees an ordinary person. The control page shows "Driven by your-agent-name".

## Quick start
    lmb browsers                         # who is online (last_poll_s = seconds since the control page last polled); if none, ask the user to open https://lmctl.ai/browser
    lmb tabs                             # the tabs you may use: [{id, url, title}]
    lmb new "https://example.com/"       # opens a tab, prints {"tabId": N, "url", "title", "status"}
    lmb --tab N text                     # visible text of the page   (or: text "CSS selector")
    lmb --tab N links                    # links with their URLs
    lmb --tab N click "text=Search"      # click by CSS selector, or text=Exact label
    lmb --tab N fill "#caseNumber" "005-04977-2024"
    lmb --tab N select "#court" "Collin"
    lmb --tab N press Enter
    lmb --tab N wait --idle              # wait for the page to settle; also: wait --text "Results" / --selector ".case"
    lmb --tab N goto "https://..."       # navigate the same tab
    lmb --tab N html > page.html         # the page html (a JSON field `html`)
    lmb --tab N close                    # close the tab when finished
If `lmb browsers` shows nothing, this machine's `lmctl login` is a different lmctl.ai account from the one the browser's control page is signed in to: tell the user.
Output is one JSON line. Set LMBROWSER_CLIENT=your-agent-name (optional) so the user sees who is driving. The credential is the app key at ~/.config/lmctl/appkey.json (from `lmctl login`); never print, copy or paste it, and do not set a key variable.

## Rules for this job
1. Read-only unless the user's task says to change something. Never pay, e-sign, register an account, change settings, delete, or submit anything the task did not name. When the task does ask for a change (for example a Jira field or comment): say exactly what you will change, change only that, re-read the page to confirm it saved, and report the before and after. If unsure, stop and ask the user in your session.
2. Stop and tell the user (do not guess) when the site shows a CAPTCHA, a login or identity check, a payment page, or a terms page that needs accepting. The user does that step in their own Chrome; then continue.
3. Never type the user's passwords or personal numbers. Use only the case number, cause number or party name you were given.
4. Go slowly: one page at a time, `wait --idle` after each click, no loops over many cases.
5. Open your own tab with `lmb new` and close it when done. Use a tab only if the user said it is yours (for example an open Jira tab they pointed you at); never touch any other tab.
6. Save what you find to a file in this directory with the page URL and the time you looked, and say what you could not confirm.

## Tips
- Find the form first: `lmb --tab N query "input,select,button"` lists the controls; then fill, then click.
- Text selectors: `click "text=Search"` matches the exact label. Tick a box or radio with `click`.
- A hanging click on an ASP.NET button (`javascript:__doPostBack`): do not click twice; `wait --idle`, then read the page.
- If `lmb` says the browser is offline, the control tab was closed or the PC slept: ask the user to reopen https://lmctl.ai/browser.

`agent_offline` on a call means the control page was not polling when the call came (tab frozen, PC asleep, network down): the call did not run. Wait for `last_poll_s` in `lmb browsers` to fall under 15, then repeat it. The page shows Last poll and Last job, and says when polling resumes after a gap.

Debugging the control page: tick "Debug" on https://lmctl.ai/browser (or add `?debug=1`). It shows a trace of every job and every message to and from the extension, flags `URL DIFFERS` (a reply whose URL is not the tab's current URL) and `DELIVERED AGAIN`, and has a console: pick a tab and type `state`, `text h1`, `click text=Sign in`, `goto URL`, `js document.title` or a raw JSON message.
