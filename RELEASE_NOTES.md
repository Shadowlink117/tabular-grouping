Phone fixes:

- **No more cards stacking down the left side.** Expanded groups used a full-width header row that broke the tab grid, leaving half-empty rows. Now the group's name sits as a label on its first card, and cards stay two to a row.
- **Groups no longer go back to how they were.** Changes were saved after a 400ms delay, so if Obsidian reloaded or Android closed the app in that window, the last collapse/expand (or other change) was lost. Changes are now saved right away.
- **A collapsed group stays collapsed after restarting the app**, even if the tab you were on is inside it.
