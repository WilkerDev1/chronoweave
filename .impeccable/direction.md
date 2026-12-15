# Direction contract

Mode: Operate. Product: personal local time tracking on Arch Linux. Confirmed stack and scope in PRODUCT.md and docs/ARCHITECTURE.md.

Visual authority: research/screenshots/calendar.jpg and research/screenshots/project-picker.jpg, captured from the user's Toggl session. Preserve the black rail/sidebar, charcoal calendar, purple timer accents, compact controls, color-coded blocks, period navigation, logged/planned headers, project/client/task hierarchy. Do not generate a new visual world, brand marketing content, or multi-user management.

User outcome: timer persists/reconnects, editing entries with notes and tags works, planned/logged calendar gestures work, projects/tasks/clients/tags organize history, reports and filters explain time by activity. Same fundamental workflows as the reference; the local implementation owns the backend and uses Local branding.

Added functions: notes editor, project/task/client/tag catalog, detail report, CSV and JSON export, settings, soft delete + undo. These extend the inherited system and do not need a separate visual concept.

Quality bar: accessible Radix overlays, real data/errors/empty states, keyboard alternative for calendar gestures, responsive structural layout, exact durable timestamps and no external runtime requests. Counts and examples in screenshots use [TEST] data, not claimed user history.

Required captured scope for review: actual IAB viewport 860x900, calendar, reports, entry editor and project picker. Requested viewport controls (1920x965 and 390x844) were called but DOM width/height remained 860x900; do not claim these are 1920 desktop or mobile captures. Responsive CSS must therefore also be reviewed from source. Mobile validation subsequently uses tests/responsive.html, a same-origin iframe with actual child document viewport verified as 390x844; mobile.png is a clipped browser screenshot at those exact dimensions, not a CSS simulated screenshot. Full pixel equivalence to all Toggl screens is outside the examined evidence; check primary workflow fidelity.

Mechanical detector ran once: sole warning overused-font for Inter. Keep it: the user pinned the reference interface, so selecting a novel display face would violate fidelity. No raster assets created for the product.
