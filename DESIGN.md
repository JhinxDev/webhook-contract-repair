# Design record

The dashboard in `web/`: an operating tool for someone asking "which orders did not arrive, and why?". Plain HTML, CSS and JavaScript, nothing loaded from other hosts.

## Tokens

| Role | Value |
| --- | --- |
| Background, panel, raised | `oklch(0.158 0.018 295)`, `oklch(0.198 0.022 295)`, `oklch(0.238 0.028 295)` |
| Text, muted | `oklch(0.95 0.008 295)`, `oklch(0.745 0.028 295)` |
| Accent | `oklch(0.51 0.21 293)` for the main action and selection only |
| Delivered, retrying, dead letter | green-teal, amber, rose. Always with an icon and a word |
| Type | Inter or Plus Jakarta Sans when installed, then the system sans. Tabular figures. Monospace only inside code blocks |
| Shape | 12px panels, 8px controls, full borders, no side stripes |

## Layout

Fluid width. Status counts double as filters. Three panes: deliveries, the selected delivery, activity. Below 1180px the activity moves under them; below 760px it is one column and a delivery takes the whole screen with a way back.

## Behaviour

Polls once a second and repaints only what changed, keeping focus and scroll. Motion is limited to a new row arriving, button presses, the toast and the live dot, and is off when reduced motion is requested. Every control is a button reachable by keyboard; arrow keys walk the delivery list.

## Checked (December 30, 2026)

Chromium at 1600x1000, 1440x900, 1024x800 and 390x844 (2x): no page overflow, every demo control exercised. Not checked: Firefox, Safari, real phones, screen readers.
