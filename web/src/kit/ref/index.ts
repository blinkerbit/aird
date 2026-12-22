// References in the kit: chips, the peek, the large viewer, suggestions, the
// sign bar, the signs guide (ⓘ) and useRefInput for any text box. The rules and the server calls
// are in '@lib/refs/*'; each section's kinds come from its manifest's `refs`.
//
//   <RefChip token={token} />                         a chip with hover/press/focus feedback and its peek
//   <RefText text={line.text} />                      text with its tokens as chips
//   refRuns(text, { keyBase, plain })                 the same inside your own rich text (chat)
//   const refs = useRefInput(box, { place });         suggestions, Ctrl/⌘+K, the phone sign bar
//   openRefViewer(item, chipEl)                       "Open large"
//   useRefSuggest({ trigger, anchor, onPick })        the headless suggestions, for rich editors
//
// The shell mounts the peek and viewer once (RefHostView, from './host').
import { setRefChipComponent } from '@lib/refs/text';
import { RefChip } from './chip';

setRefChipComponent(RefChip);

export { RefChip, type RefChipProps } from './chip';
export { RefText, refRuns, useRefTokens, type RefRunOptions, type RefTextProps } from '@lib/refs/text';
export { RefPeek, RefPeekHost } from './peek';
export { RefViewerHost } from './viewer';
export { RefSuggestList, RefOptionRow, kindsForTrigger, useRefSearch, useRefSuggest, type RefSuggest, type RefSuggestListProps, type RefSuggestOptions } from './suggest';
export { RefPicker, type RefPickerProps } from './picker';
export { SignBar, BAR_KINDS, type SignBarProps } from './signbar';
export { RefGuide, RefGuideButton, GUIDE_KINDS, guideKinds, type RefGuideProps } from './guide';
export { isCancel, replaceRange, useRefInput, type PickedRef, type RefInput, type RefInputOptions } from './input';
export { accessQuestions } from './access';
export { placeSpace, sealShareFor, shareField, shareForPlace, type ShareBody } from './share-e2ee';
export { caretAnchor, caretPoint } from './caret';
export { AskAccessButton, LinkedFrom, RefStateBody, useLazyPart } from './body';
export { chipView, liveText, goneText, kindName, sectionName } from './labels';
export { closePeek, closeRefViewer, hoverChip, leaveChip, openRefViewer, peekState, togglePeek, viewerState } from './state';
export { isSealedText, openSharedCopy, openSharedFile, openTitle, openedEntry, openedText, sealedWhere, useOpenedRef, withOpenedTitle, withOpenedTitleNow, LOCKED, OPENING, type MaybeSealed, type SealedWhere, type SharedCopy } from './sealed';
