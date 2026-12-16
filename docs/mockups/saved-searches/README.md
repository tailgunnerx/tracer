# Saved searches redesign (work in progress)

Status: reference mockups, ready to merge as docs. They are not the finished design. Nothing here is wired to the app, and the real Document Review saved-searches panel has not been changed.

## Files

- `compare-today-and-proposals.html`: the panel as it is today next to three proposals. "Proposed" is a first take, "Proposed B" follows Blueprint's published sizes, "Proposed C" is B with criteria shown on each row.
- `proposed-e.html`: the current favourite. One resizable panel (drag the right edge), all folders collapsed to start, 41 invented searches with folders up to five levels deep.
  - Each search shows up to three criteria, one line each, then a "+N more" link that opens a window with every criterion and a fixed X.
  - An eye button (left of "Save current") hides or shows the criteria. When hidden, search rows shrink to the same height as folder rows.
  - Counts have parentheses, for example (27) for a folder and (212) for a search's documents.
  - A boxed "D" badge marks dynamic searches (invented: every third one).
  - Right-click menu: Run Search, View criteria (new), Copy Internal Share Link, Properties (new), Delete Saved Search. Dynamic Folder and Change Folder Path moved into Properties.
  - Properties is a Blueprint-style dialog with General and Criteria tabs. General has name, folder path, the Dynamic folder switch and a "Sync now" button (greyed out when the switch is off). The Criteria tab is a builder (pick a field, type a value) with an "Edit as text" switch. The Permissions tab holds "who can see it": Private or Shared, and for Shared an access list (fixed owner row, plus people and roles set to View, Edit or Manage; the level meanings are a first guess). The details strip has a Criteria button that jumps straight to that tab.
  - "Suggest name" button (Save current dialog and Properties): writes a name from the criteria only, never the folder path. OR, AND, NOT and NEAR are in full caps, search words are in quotes, exclusions are always kept, and long OR lists show the first two terms plus "+N". Names are capped at roughly 90 characters. A small curved-arrow Undo button next to it puts the previous name back. The Save current and Properties windows can be dragged wider or narrower from either side edge. Each criterion type has a rule: plain names and types stay bare (Phillip Allen, docx), while vague values and attributes keep their label (Date: any, Custodian: all, Tag: not hot, Size: under 50 KB, To: empty).

All data is invented. Open the HTML files directly in a browser; no server is needed.

## Not done yet

- Permissions is mocked with invented people and roles; the real access levels and what they allow still need deciding.
- Folder path should become its own sub-panel or window with a folder tree for restructuring and a dynamic folder option.
- Blueprint PanelStack-style sub-panels (a main Properties list that pushes into Permissions, Folder, Criteria with a back button) were being evaluated. Blueprint's own panel-stack and drawer styles were read for sizes only; no Blueprint code is used.
- Nothing is built into `web/ediscovery` yet. The mockups use plain CSS with Blueprint-inspired sizes and Tracer's green.
