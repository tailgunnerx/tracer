# Desk: Team Workload and Tags (notes for later)

Status: **notes only, nothing built.** These are requests captured from the product owner on 2026-12-15 so they are not lost. No code is changed by this document.

## 1. Team Workload pop-out

**Static top bar**
- Keep a fixed top bar in the Team Workload pop-out, including the clickable top boxes (for example "Open jobs").
- Each top box should act as a filter for exactly what it says. Clicking "Open jobs" shows only open jobs, and so on for the other boxes.

**Right-click menu on a team member**
- Make it obvious at a glance when nothing is assigned to someone.
- Right-clicking a person's name opens a small menu with at least:
  - **Assign a job:** filters the queue to all unassigned tasks, so the manager can pick one to give to that person.
  - **Unassign all tasks:** removes every task from that person in one action. Use case: someone leaves or goes home sick mid-shift and their work has to go back to the queue.

**Status dropdown**
- The status dropdown on each task should also offer **On Hold**.
- On Hold should also be available from the right-click menu on a job in the queue, which already exists.

## 2. Tags column in the job queue

**Problem:** several tags should be applicable to a job (separate from Priority), but the tag column has a size problem. Many tags can push the job row's dimensions and make the queue look broken.

**Idea:** keep the row a fixed size and show only as many tags as fit, then a "..." (or "+N") control. Clicking it opens a small drop-out window listing every tag on that job, so all tags can be seen without resizing the row.

**Acceptance (rough):**
- A job with many tags does not change the row height or width.
- All tags on a job can be seen from the "..." window.
- Applying several tags to one job works from the existing tag control.

## Open questions
- Which top boxes should the static bar include, and should they combine (for example Open plus assigned to one person)?
- Should "Unassign all tasks" ask for confirmation, and should it notify the people affected?
- Should "Assign a job" also remember who was clicked, so the next unassigned task clicked is assigned straight to them?
