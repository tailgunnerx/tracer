# Saved searches redesign (work in progress)

Status: STILL WORKING ON IT. These are reference mockups only. Nothing here is wired to the app, and the real Document Review saved-searches panel has not been changed.

## Files

- `compare-today-and-proposals.html`: the panel as it is today next to three proposals. "Proposed" is a first take, "Proposed B" follows Blueprint's published sizes, "Proposed C" is B with criteria shown on each row.
- `proposed-e.html`: the current favourite. One resizable panel (drag the right edge), all folders collapsed to start, 41 invented searches with folders up to five levels deep.
  - Each search shows up to three criteria, one line each, then a "+N more" link that opens a window with every criterion and a fixed X.
  - Right-click menu: Run Search, View criteria (new), Copy Internal Share Link, Properties (new), Delete Saved Search. Dynamic Folder and Change Folder Path moved into Properties.
  - Properties is a Blueprint-style dialog with General and Criteria tabs. The Criteria tab is a builder (pick a field, type a value) with an "Edit as text" switch. The details strip has a Criteria button that jumps straight to that tab.

All data is invented. Open the HTML files directly in a browser; no server is needed.

## Not done yet

- Who can see it should become a Permissions section (roles and people, view/edit levels), not just Shared/Private.
- Folder path should become its own sub-panel or window with a folder tree for restructuring and a dynamic folder option.
- Blueprint PanelStack-style sub-panels (a main Properties list that pushes into Permissions, Folder, Criteria with a back button) were being evaluated. Blueprint's own panel-stack and drawer styles were read for sizes only; no Blueprint code is used.
- Nothing is built into `web/ediscovery` yet. The mockups use plain CSS with Blueprint-inspired sizes and Tracer's green.
