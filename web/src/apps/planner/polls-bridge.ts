// The Planner shows Polls' own screens and data (see lists-bridge.ts): the one
// place it reaches into that section. Loaded only with the Planner's screen.
// eslint-disable-next-line aird-web/boundaries -- the Planner hosts Polls' screens (docs/planner-release.md E)
export { PollView } from '../polls/ui/PollView';
// eslint-disable-next-line aird-web/boundaries -- the Planner hosts Polls' screens (docs/planner-release.md E)
export { Rail as PollsRail } from '../polls/ui/Rail';
// eslint-disable-next-line aird-web/boundaries -- the Planner hosts Polls' screens (docs/planner-release.md E)
export { PollDialog } from '../polls/ui/PollDialog';
// eslint-disable-next-line aird-web/boundaries -- the Planner hosts Polls' screens (docs/planner-release.md E)
export { usePolls } from '../polls/data/store';
// eslint-disable-next-line aird-web/boundaries -- Decisions shows closed polls and their results
export { isClosed, optionText, winnerOf } from '../polls/data/model';
// eslint-disable-next-line aird-web/boundaries -- Decisions shows closed polls and their results
export type { PollRecord } from '../polls/data/model';
